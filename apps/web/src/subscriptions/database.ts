import mysql from "mysql2/promise";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";

import { getEggheadMysqlPool } from "../db/local-docker";
import { membershipConnection } from "./writer-connection";
import * as schema from "../db/schema";
import { getEggheadRuntime } from "../runtime";
import { assertMembershipWritesAllowed } from "./write-policy";
import { subscriptionWriterOptions } from "./production";

let writer: MySql2Database<typeof schema> | undefined;
let guarded: mysql.Pool | undefined;

/** Local rehearsals share their disposable fixture. Only the subscription
 * capability can open this production pool. Never fall back to the site reader.
 */
function membershipPool() {
  if (!guarded) {
    const local = getEggheadRuntime() === "local";
    const pool = local ? getEggheadMysqlPool() : mysql.createPool(subscriptionWriterOptions());
    if (!local)
      pool.pool.on("connection", (connection) => {
        connection.query("SET time_zone = '+00:00'", (error) => {
          if (error) connection.destroy();
        });
      });
    guarded = membershipConnection(pool);
  }
  return guarded;
}

export function getMembershipDatabase() {
  assertMembershipWritesAllowed();
  writer ??= drizzle(membershipPool(), { mode: "planetscale", schema });
  return writer;
}

/** The same guarded primary pool for hand-written reviewed reads (native
 * signup routing). Every statement still passes the writer allowlist.
 */
export function getMembershipSqlClient() {
  assertMembershipWritesAllowed();
  const pool = membershipPool();
  return {
    query: async (sql: string, values: unknown[] = []) => {
      const [rows, fields] = await pool.query(sql, values);
      return [rows, fields] as const;
    },
  };
}
