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
] as const;

/**
 * While a change is in one of these states, its `oldHmac` is a former address:
 * nobody can sign up with it, and the Rails sync can't put it back. An undone
 * change leaves no former address behind.
 */
export const FORMER_ADDRESS_STATES = [
  "stripe_pending",
  "done",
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
