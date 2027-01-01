import { char, datetime, index, json, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

// The manual migration pins ascii_bin for exact identifier comparisons.
export const marketingOptOut = mysqlTable(
  "MarketingOptOut",
  {
    id: char("id", { length: 36 }).primaryKey(),
    eventKey: char("eventKey", { length: 64 }).notNull(),
    kind: varchar("kind", {
      length: 16,
      enum: ["user", "contact", "cio", "address", "key"],
    }).notNull(),
    identifier: varchar("identifier", { length: 255 }).notNull(),
    source: varchar("source", { length: 64 }).notNull(),
    refusedAt: datetime("refusedAt", { fsp: 3 }).notNull(),
    originalId: char("originalId", { length: 36 }),
    endedAt: datetime("endedAt", { fsp: 3 }),
    endReason: varchar("endReason", { length: 16, enum: ["click", "release", "support"] }),
    endingKey: char("endingKey", { length: 64 }),
  },
  (row) => ({
    event: uniqueIndex("MarketingOptOut_event").on(row.eventKey, row.kind, row.identifier),
    match: index("MarketingOptOut_match").on(row.identifier, row.kind, row.endedAt),
    original: index("MarketingOptOut_original").on(row.originalId),
  }),
);

export const marketingSavedChoice = mysqlTable(
  "MarketingSavedChoice",
  {
    cioId: varchar("cioId", { length: 255 }).primaryKey(),
    choices: json("choices").notNull(),
    readAt: datetime("readAt", { fsp: 3 }).notNull(),
    refusalId: char("refusalId", { length: 36 }).notNull(),
  },
  (row) => ({ refusal: index("MarketingSavedChoice_refusal").on(row.refusalId) }),
);
