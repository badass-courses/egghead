import mysql from "mysql2/promise";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";

import { getEggheadMysqlPool } from "../db/local-docker";
import { membershipConnection } from "./writer-connection";
import * as schema from "../db/schema";
import { getEggheadRuntime } from "../runtime";
import { assertMembershipWritesAllowed } from "./write-policy";
import { subscriptionWriterOptions } from "./production";

let writer: MySql2Database<typeof schema> | undefined;

/** Local rehearsals share their disposable fixture. Only the subscription
 * capability can open this production pool. Never fall back to the site reader.
 */
export function getMembershipDatabase() {
  assertMembershipWritesAllowed();
  if (!writer) {
    const local = getEggheadRuntime() === "local";
    const pool = local ? getEggheadMysqlPool() : mysql.createPool(subscriptionWriterOptions());
    if (!local)
      pool.pool.on("connection", (connection) => {
        connection.query("SET time_zone = '+00:00'", (error) => {
          if (error) connection.destroy();
        });
      });
    writer = drizzle(membershipConnection(pool), { mode: "planetscale", schema });
  }
  return writer;
}
