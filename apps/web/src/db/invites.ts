import { sql } from "drizzle-orm";
import { mysqlEnum, timestamp, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

// Existing deployed app-owned table, also declared by the builder schema.
// Export it to web schema tools so they cannot drop its table or erasure indexes.
export const invites = mysqlTable("Invite", {
  id: varchar("id", { length: 191 }).primaryKey(),
  inviteState: mysqlEnum("inviteState", [
    "INITIATED",
    "VERIFIED",
    "CANCELED",
    "EXPIRED",
    "COMPLETED",
  ])
    .default("INITIATED")
    .notNull(),
  inviteEmail: varchar("inviteEmail", { length: 191 }).notNull(),
  acceptedEmail: varchar("acceptedEmail", { length: 191 }),
  userId: varchar("userId", { length: 255 }),
  invitedById: varchar("invitedById", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow(),
  expiresAt: timestamp("expiresAt").default(sql`(CURRENT_TIMESTAMP + INTERVAL 7 DAY)`),
  canceledAt: timestamp("canceledAt"),
  confirmedAt: timestamp("confirmedAt"),
  completedAt: timestamp("completedAt"),
});
