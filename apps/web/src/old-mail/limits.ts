import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";

// The firewall counts every POST to the dedicated address route per IP.
// The alert counts new address stops across workers after commit.
export const recentTyped = sql`SELECT 1 FROM egghead_MarketingOptOut FORCE INDEX (MarketingOptOut_refused)
 WHERE refusedAt >= UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE
 AND source='old-mail-typed' AND originalId IS NULL LIMIT 100`;
export async function checkVolume(tx: Pick<MySql2Database, "execute">) {
  const [rows] = await tx.execute(recentTyped);
  if (!Array.isArray(rows)) throw new Error("Limit unavailable");
  if (rows.length >= 100) console.error("old_mail_failed count=1 alert=old-mail-volume");
}
