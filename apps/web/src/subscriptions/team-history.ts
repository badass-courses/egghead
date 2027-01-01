import { desc, eq, sql } from "drizzle-orm";
import type { RowDataPacket } from "mysql2";
import { z } from "zod";
import { getEggheadDatabase } from "../db/adapter";
import { getEggheadMysqlPool } from "../db/local-docker";
import { seatHistory } from "../db/team-seat-history";
import { users } from "../db/schema";
import type { SubscriptionState } from "./lifecycle";
import { teamGraceEnabled } from "./write-policy";

const receipt = z.object({
  teamActivated: z.literal(true),
  teamCheckout: z.object({
    origin: z.literal("signed"),
    version: z.literal(1),
    quote: z.object({ mode: z.literal("test") }),
  }),
  handover: z.undefined().optional(),
});
export function graceTeam(fields: unknown) {
  return teamGraceEnabled() && receipt.safeParse(fields).success;
}

export async function formerMembers(subscriptionId: string, state: SubscriptionState) {
  const rows = await getEggheadDatabase()
    .select({
      id: seatHistory.id,
      userId: users.id,
      email: users.email,
      name: users.name,
      joinedAt: seatHistory.joinedAt,
      removedAt: seatHistory.removedAt,
      reason: seatHistory.reason,
    })
    .from(seatHistory)
    .innerJoin(users, sql`BINARY ${users.id} = ${seatHistory.userId}`)
    .where(eq(seatHistory.subscriptionId, subscriptionId))
    .orderBy(desc(seatHistory.id));
  const seen = new Set(state.assignments.map((a) => a.userId));
  return rows.filter((row) => {
    if (seen.has(row.userId)) return false;
    seen.add(row.userId);
    return true;
  });
}

// Use the whole current membership interval, including today. The learning
// dashboard's rolling eight-week window would tie everyone inactive for longer.
export async function lastLessons(state: SubscriptionState, now: number) {
  const where = state.assignments
    .map(() => "(p.userId = ? AND p.completedAt >= FROM_UNIXTIME(?))")
    .join(" OR ");
  const [rows] = await getEggheadMysqlPool().execute<
    (RowDataPacket & { userId: string; lastMs: number | string })[]
  >(
    `
    SELECT p.userId, CAST(UNIX_TIMESTAMP(MAX(p.completedAt))*1000 AS UNSIGNED) AS lastMs
    FROM egghead_ResourceProgress p JOIN egghead_ContentResource r ON r.id=p.resourceId
    WHERE (${where}) AND p.completedAt <= FROM_UNIXTIME(?) AND r.deletedAt IS NULL
    AND (r.type='lesson' OR (r.type='post' AND r.fields->>'$.postType'='lesson'))
    GROUP BY p.userId`,
    [...state.assignments.flatMap((a) => [a.userId, a.assignedAt / 1000]), now / 1000],
  );
  return new Map(rows.map((r) => [r.userId, Number(r.lastMs)]));
}
