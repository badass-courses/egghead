import { timestamp, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

export const erasureSuppression = mysqlTable("ErasureSuppression", {
  hmac: varchar("hmac", { length: 64 }).primaryKey(),
  source: varchar("source", { length: 64 }).notNull(),
  createdAt: timestamp("createdAt", { mode: "date", fsp: 3 }).defaultNow().notNull(),
});
