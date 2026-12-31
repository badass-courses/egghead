import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";

// The firewall counts every POST to the dedicated address route per IP.
// This shared ceiling counts only actual new address stops across workers.
export const recentTyped = sql`SELECT 1 FROM egghead_MarketingOptOut FORCE INDEX (MarketingOptOut_refused)
 WHERE refusedAt >= UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE
 AND source='old-mail-typed' AND originalId IS NULL LIMIT 100`;
export async function belowLimit(tx: Pick<MySql2Database, "execute">) {
  const [rows] = await tx.execute(recentTyped);
  if (!Array.isArray(rows)) throw new Error("Limit unavailable");
  return rows.length < 100;
}
