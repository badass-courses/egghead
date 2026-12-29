import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";

export class MissingMarketingKey extends Error {}

export function markerRow(key: string) {
  if (!key || key.trim() !== key) throw new MissingMarketingKey();
  return {
    id: "marketing-key-v1",
    eventKey: "marketing-key-v1",
    kind: "key" as const,
    identifier: createHmac("sha256", key).update("egghead marketing list v1").digest("hex"),
    source: "marker",
    refusedAt: new Date("2000-01-01T00:00:00Z"),
  };
}

export const markerSql = `SELECT identifier FROM egghead_MarketingOptOut
  WHERE id='marketing-key-v1' AND kind='key' AND eventKey='marketing-key-v1'
  AND source='marker' AND originalId IS NULL AND endedAt IS NULL
  AND endReason IS NULL AND endingKey IS NULL`;

export function markerMatches(rows: unknown, key: string) {
  return (
    Array.isArray(rows) && rows.length === 1 && rows[0]?.identifier === markerRow(key).identifier
  );
}

export async function checkMarker(db: Pick<MySql2Database, "execute">, key: string, lock = false) {
  const [rows] = await db.execute(sql.raw(markerSql + (lock ? " FOR SHARE" : "")));
  if (!markerMatches(rows, key)) throw new MissingMarketingKey();
}
