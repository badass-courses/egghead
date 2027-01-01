import { bigint, mysqlEnum, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

export const seatHistory = mysqlTable("TeamSeatHistory", {
  id: bigint("id", { mode: "number", unsigned: true }).autoincrement().primaryKey(),
  subscriptionId: varchar("subscriptionId", { length: 191 }).notNull(),
  userId: varchar("userId", { length: 191 }).notNull(),
  joinedAt: bigint("joinedAt", { mode: "number" }).notNull(),
  removedAt: bigint("removedAt", { mode: "number" }).notNull(),
  removedBy: varchar("removedBy", { length: 191 }),
  reason: mysqlEnum("reason", ["owner", "reduction", "expired"]).notNull(),
});
