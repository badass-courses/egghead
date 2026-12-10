import { timestamp, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

export const erasureSuppression = mysqlTable("ErasureSuppression", {
  hmac: varchar("hmac", { length: 64 }).primaryKey(),
  source: varchar("source", { length: 64 }).notNull(),
  createdAt: timestamp("createdAt", { mode: "date", fsp: 3 }).defaultNow().notNull(),
  liftedAt: timestamp("liftedAt", { mode: "date", fsp: 3 }),
  liftedSource: varchar("liftedSource", { length: 64 }),
  railsReturnedAt: timestamp("railsReturnedAt", { mode: "date", fsp: 3 }),
  railsReturnedUserId: varchar("railsReturnedUserId", { length: 191 }),
  reErasedAt: timestamp("reErasedAt", { mode: "date", fsp: 3 }),
  selfSignInRequestedAt: timestamp("selfSignInRequestedAt", { mode: "date", fsp: 3 }),
  selfSignInExpiresAt: timestamp("selfSignInExpiresAt", { mode: "date", fsp: 3 }),
  selfSignInNonce: varchar("selfSignInNonce", { length: 64 }),
  selfSignInTokenHash: varchar("selfSignInTokenHash", { length: 255 }),
});
