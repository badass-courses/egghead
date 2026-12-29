import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { checkMarker, MissingMarketingKey } from "../apps/web/src/marketing/marker";
import { drizzle } from "drizzle-orm/mysql2";
import { z } from "zod";
import type { Connection } from "mysql2/promise";
import {
  eventDigest,
  marketingEnabled,
  marketingError,
  marketingKey,
} from "../apps/web/src/marketing/opt-out";
import { refuseChange } from "./member-email-change-model";
import { select } from "./member-email-change-read";

export function refuseMarketing(error: unknown): never {
  const { errno } = marketingError(error);
  if (errno === 1205 || errno === 1213) refuseChange("TRY_AGAIN");
  if (error instanceof MissingMarketingKey || [1054, 1142, 1143, 1146].includes(errno))
    refuseChange("MARKETING_LIST_UNAVAILABLE");
  throw error;
}

export async function checkMarketingList(db: Connection, lock = false) {
  try {
    if (marketingEnabled()) return await checkMarker(drizzle(db), marketingKey(), lock);
    // Before installation the address tool needs no list or marketing key.
    const tables = await select(
      db,
      z.object({ present: z.literal(1) }),
      "SELECT 1 AS present FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?",
      ["egghead_MarketingOptOut"],
    );
    if (tables.length) refuseChange("MARKETING_LIST_UNAVAILABLE");
  } catch (error) {
    refuseMarketing(error);
  }
}

/** Only a refusal strictly before the recorded move can leave this mailbox.
 * A later click, a tie or uncertain ownership keeps the mailbox blocked. */
export async function releaseMarketing(
  db: Connection,
  email: string,
  oldHmac: string,
  approved?: string,
) {
  await checkMarketingList(db, approved !== undefined);
  if (!marketingEnabled()) {
    if (approved !== undefined) refuseChange("PLAN_MISMATCH");
    return undefined;
  }
  const lock = approved !== undefined ? " FOR UPDATE" : "";
  const address = await suppressionHmac(email, marketingKey());
  const members = await select(
    db,
    z.object({ userId: z.string(), email: z.string(), moved: z.string() }),
    `SELECT c.userId,u.email,CAST(c.createdAt AS CHAR) AS moved FROM egghead_MemberEmailChange c
      JOIN egghead_User u ON u.id=c.userId AND BINARY u.id=BINARY c.userId
      WHERE c.oldHmac=? AND c.state='done' ORDER BY c.createdAt DESC,c.id${lock}`,
    [oldHmac],
  );
  const rows = await select(
    db,
    z.object({
      id: z.string(),
      owner: z.string().nullable(),
      ended: z.number(),
      at: z.string(),
      eventKey: z.string(),
    }),
    `SELECT a.id, a.eventKey, CAST(a.refusedAt AS CHAR) AS \`at\`, u.identifier AS owner, (u.endedAt IS NOT NULL) AS ended
       FROM egghead_MarketingOptOut a LEFT JOIN egghead_MarketingOptOut u ON u.eventKey=a.eventKey AND u.kind='user'
       WHERE a.kind='address' AND a.identifier=? AND a.endedAt IS NULL ORDER BY a.id,u.identifier${lock}`,
    [address],
  ).catch(refuseMarketing);
  const member = members[0];
  const movable =
    member && members.every((m) => m.userId === member.userId)
      ? rows.filter(
          (r) =>
            r.at < member.moved &&
            (!r.owner || r.owner === member.userId) &&
            !rows.some((other) => other.id === r.id && other.owner !== r.owner),
        )
      : [];
  const digest = eventDigest("release", address, JSON.stringify(members), JSON.stringify(rows));
  if (approved !== undefined) {
    if (digest !== approved) refuseChange("PLAN_MISMATCH");
    if (member && movable.length) {
      const current = await suppressionHmac(member.email, marketingKey());
      const ids = movable.map((row) => row.id);
      const open = movable.filter((row) => !row.ended).map((row) => row.id);
      const marks = ids.map(() => "?").join(",");
      // The release may follow a move made before the list was installed.
      const copy = async (kind: "user" | "address", value: string) => {
        if (!open.length) return;
        await db
          .query(
            `INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId)
          SELECT UUID(),a.eventKey,?,?,a.source,a.refusedAt,a.id FROM egghead_MarketingOptOut a
          LEFT JOIN egghead_MarketingOptOut existing ON existing.eventKey=a.eventKey AND existing.kind=? AND existing.identifier=?
          WHERE a.id IN (${open.map(() => "?").join(",")}) AND existing.id IS NULL`,
            [kind, value, kind, value, ...open],
          )
          .catch(refuseMarketing);
      };
      await copy("user", member.userId);
      await copy("address", current);
      await db
        .query(
          `UPDATE egghead_MarketingOptOut SET endedAt=UTC_TIMESTAMP(3),endReason='release',endingKey=? WHERE id IN (${marks}) AND endedAt IS NULL`,
          [digest, ...ids],
        )
        .catch(refuseMarketing);
    }
  }
  const mailboxes = new Set(rows.map((row) => row.id));
  return { digest, kept: mailboxes.size - movable.length };
}
