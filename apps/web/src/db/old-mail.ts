import { char, index, tinyint, varchar } from "drizzle-orm/mysql-core";
import { mysqlTable } from "./mysql-table";

export const deliveryLinks = mysqlTable(
  "MarketingDeliveryLink",
  {
    deliveryHash: char("deliveryHash", { length: 64 }).primaryKey(),
    blockHash: char("blockHash", { length: 64 }).notNull(),
    addressHash: char("addressHash", { length: 64 }).notNull(),
    contactHash: char("contactHash", { length: 64 }),
    sealedContact: varchar("sealedContact", { length: 128 }),
    sameAddress: tinyint("sameAddress", { unsigned: true }).notNull(),
  },
  (row) => ({
    block: index("MarketingDeliveryLink_block").on(row.blockHash),
    contact: index("MarketingDeliveryLink_contact").on(row.contactHash),
  }),
);
