import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { blockKey, marketingEnabled, marketingKey, MissingMarketingKey } from "./opt-out";

/** With the member locked, copy an unclaimed refusal once. If someone else
 * claimed it, every such owner must have left before this refusal and released
 * the address. Even an ended copy for this member prevents a second copy. */
export async function copyAddressRefusals(
  tx: Pick<MySql2Database, "execute">,
  userId: string,
  email: string,
) {
  if (!marketingEnabled()) return;
  const hash = await suppressionHmac(email, marketingKey());
  const oldHmac = await suppressionHmac(email, blockKey());
  await tx.execute(
    sql`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId)
      SELECT UUID(),a.eventKey,'user',${userId},a.source,a.refusedAt,a.id
      FROM egghead_MarketingOptOut a
      LEFT JOIN egghead_MarketingOptOut u ON u.eventKey=a.eventKey AND u.kind='user'
      LEFT JOIN (SELECT BINARY userId AS owner, MAX(createdAt) AS moved
        FROM egghead_MemberEmailChange WHERE oldHmac=${oldHmac} AND state='released' GROUP BY BINARY userId) c
        ON c.owner=BINARY u.identifier AND u.identifier<>${userId} AND c.moved<=a.refusedAt
      WHERE a.kind='address' AND a.identifier=${hash} AND a.endedAt IS NULL
      GROUP BY a.id,a.eventKey,a.source,a.refusedAt HAVING COUNT(u.id)=COUNT(c.owner)`,
  );
}

/** Keep a paid seat when the list is offline. The address still blocks mail,
 * and a change of address must copy again before it can commit. */
export async function copyAtSignup(
  tx: Pick<MySql2Database, "execute">,
  userId: string,
  email: string,
) {
  try {
    await copyAddressRefusals(tx, userId, email);
  } catch (error) {
    // Only configuration and known table or column permission errors are
    // safe to pass over. Other errors must abort the entire paid transaction.
    if (!(error instanceof MissingMarketingKey) && !unavailableTable(error)) throw error;
    console.error("marketing_copy_failed count=1 alert=marketing-copy");
  }
}

function unavailableTable(error: unknown): boolean {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    if ("errno" in error)
      return error.errno === 1146 || error.errno === 1142 || error.errno === 1143;
    error = error.cause;
  }
  return false;
}
