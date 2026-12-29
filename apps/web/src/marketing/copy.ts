import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { users } from "../db/schema";
import { eq, sql } from "drizzle-orm";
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
  tx: Pick<MySql2Database, "execute" | "select">,
  userId: string,
  email: string,
) {
  try {
    await copyAddressRefusals(tx, userId, email);
  } catch (error) {
    if (
      !(error instanceof MissingMarketingKey) &&
      ![1054, 1146, 1142, 1143].includes(mysqlNumber(error))
    )
      abortCopy(error);
    // The caller just inserted this row. A proxy may have rolled back
    // the transaction even for an otherwise recoverable error.
    const [member] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
      .for("update")
      .catch(abortCopy);
    if (member?.id !== userId || member.email !== email) abortCopy(error);
    console.error("marketing_copy_failed count=1 alert=marketing-copy");
  }
}

function abortCopy(error: unknown): never {
  const errno = mysqlNumber(error);
  const level = errno === 1205 || errno === 1213 ? "warning" : "alert";
  console.error(`marketing_copy_aborted errno=${errno} ${level}=marketing-copy-aborted`);
  throw error;
}

function mysqlNumber(error: unknown): number {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    if ("errno" in error && typeof error.errno === "number" && Number.isSafeInteger(error.errno))
      return error.errno;
    error = error.cause;
  }
  return 0;
}
