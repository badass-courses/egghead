import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { isLockConflict } from "../subscriptions/store";
import { blockKey, marketingEnabled, marketingKey } from "./opt-out";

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
      LEFT JOIN egghead_MemberEmailChange c ON c.oldHmac=${oldHmac} AND c.state='released'
        AND BINARY c.userId=BINARY u.identifier AND u.identifier<>${userId} AND c.createdAt<=a.refusedAt
      WHERE a.kind='address' AND a.identifier=${hash} AND a.endedAt IS NULL
      GROUP BY a.id,a.eventKey,a.source,a.refusedAt HAVING COUNT(u.id)=COUNT(c.id)`,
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
    if (isLockConflict(error)) throw error;
    console.error("marketing_copy_failed count=1 alert=marketing-copy");
  }
}
