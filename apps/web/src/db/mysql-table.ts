import { mysqlTableCreator } from "drizzle-orm/mysql-core";
import { withErasureIndexes } from "./erasure-indexes";

export const EGGHEAD_TABLE_PREFIX = "egghead_";

export const mysqlTable = withErasureIndexes(
  mysqlTableCreator((name) => `${EGGHEAD_TABLE_PREFIX}${name}`),
);

export function getEggheadTableName(name: string) {
  return `${EGGHEAD_TABLE_PREFIX}${name}`;
}
