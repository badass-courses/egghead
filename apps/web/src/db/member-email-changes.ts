import { sql } from "drizzle-orm";
import { char, datetime, index, varchar } from "drizzle-orm/mysql-core";

import { mysqlTable } from "./mysql-table";

export const MEMBER_EMAIL_CHANGE_STATES = [
  /** The database has the new address; Stripe isn't confirmed yet. */
  "stripe_pending",
  "done",
  /** The database has the old address back; Stripe isn't confirmed yet. */
  "undo_pending",
  "undone",
  /**
   * A second row, written in the same transaction as `undo_pending`: the move
   * back, with its own time and the two hashes swapped. The first row can't say
   * when the undo happened, and the erasure pass has to know.
   */
  "moved_back",
  /**
   * Somebody else has the old address now and may sign up with it: Support
   * confirmed who. The member still moved off it, so a release has no undo.
   */
  "released",
] as const;

/**
 * While a change is in one of these states, its `oldHmac` is a former address:
 * the new site starts no account there, and the Rails import can't put it back
 * on that member. Rails itself can still sell to it.
 *
 * `undo_pending` is left out because the member already has the old address back
 * in our database by then; only Stripe is outstanding. `moved_back` is left out
 * because its `oldHmac` is the address of the undone change, often a typo that
 * was never the member's, and stays open to its owner. `released` is left out
 * because the address is somebody else's now.
 */
export const FORMER_ADDRESS_STATES = [
  "stripe_pending",
  "done",
] as const satisfies readonly (typeof MEMBER_EMAIL_CHANGE_STATES)[number][];

/**
 * The member was moved off `oldHmac` and hasn't been moved back, whoever has the
 * address now. The Rails import never puts it back on that member.
 */
export const MOVED_OFF_STATES = [
  ...FORMER_ADDRESS_STATES,
  "released",
] as const satisfies readonly (typeof MEMBER_EMAIL_CHANGE_STATES)[number][];

/**
 * One row per operator-made change of a member's email: hashes only, never an
 * address. The reviewed DDL is apps/web/src/signup/migrations/
 * 0004-member-email-change.sql; this definition mirrors it. Until that DDL is
 * applied, every reader must tolerate the missing table. Character sets and
 * collations are pinned by that SQL file only; Drizzle can't state them here.
 *
 * `oldHmac` and `newHmac` are erasure suppression HMACs of the normalised
 * addresses. Writers must store `createdAt` in UTC whatever their connection's
 * time zone: the erasure pass compares it with the time of a request.
 */
export const memberEmailChanges = mysqlTable(
  "MemberEmailChange",
  {
    id: char("id", { length: 36 }).notNull().primaryKey(),
    userId: varchar("userId", { length: 255 }).notNull(),
    oldHmac: char("oldHmac", { length: 64 }).notNull(),
    newHmac: char("newHmac", { length: 64 }).notNull(),
    state: varchar("state", { length: 16, enum: MEMBER_EMAIL_CHANGE_STATES }).notNull(),
    createdAt: datetime("createdAt", { mode: "date", fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (change) => ({
    oldHmacIdx: index("MemberEmailChange_oldHmac_idx").on(change.oldHmac),
    userIdIdx: index("MemberEmailChange_userId_idx").on(change.userId),
  }),
);
