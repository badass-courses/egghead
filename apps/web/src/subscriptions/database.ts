import mysql from "mysql2/promise";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";

import { createPool } from "../db/create-pool";
import { getEggheadMysqlPool } from "../db/local-docker";
import { HANDOVER_WRITER } from "./handover-statements";
import { membershipConnection } from "./writer-connection";
import * as schema from "../db/schema";
import { getEggheadRuntime } from "../runtime";
import { assertMembershipWritesAllowed } from "./write-policy";
import { subscriptionWriterOptions } from "./production";

let writer: MySql2Database<typeof schema> | undefined;
let handoverWriter: MySql2Database<typeof schema> | undefined;
let primary: mysql.Pool | undefined;
/** False when `primary` is the local shared pool, which `local-docker.ts` owns and ends. */
let ownsPrimary = false;
let guarded: mysql.Pool | undefined;
let handoverGuarded: mysql.Pool | undefined;

/** Local rehearsals share their disposable fixture. Only the subscription
 * capability can open this production pool. Never fall back to the site reader.
 */
function primaryPool() {
  if (!primary) {
    const local = getEggheadRuntime() === "local";
    const pool = local
      ? getEggheadMysqlPool()
      : createPool(subscriptionWriterOptions(), "subscriptions");
    ownsPrimary = !local;
    if (!local)
      pool.pool.on("connection", (connection) => {
        connection.query("SET time_zone = '+00:00'", (error) => {
          if (error) connection.destroy();
        });
      });
    primary = pool;
  }
  return primary;
}

/**
 * End the subscription writers' primary pool, if this module opened it, and
 * forget every writer on it, so a CLI can exit (PR 189 M9). Safe to call twice.
 */
export async function closeSubscriptionPools(): Promise<void> {
  const open = ownsPrimary ? primary : undefined;
  primary = undefined;
  ownsPrimary = false;
  guarded = undefined;
  handoverGuarded = undefined;
  writer = undefined;
  handoverWriter = undefined;
  if (open) await open.end();
}

function membershipPool() {
  guarded ??= membershipConnection(primaryPool());
  return guarded;
}

export function getMembershipDatabase() {
  assertMembershipWritesAllowed();
  writer ??= drizzle(membershipPool(), { mode: "planetscale", schema });
  return writer;
}

/**
 * The team handover's writer (team-seats S5, review r1 R6): the same primary
 * pool behind its own exact-match allowlist (`handover-statements.ts`), used
 * only by `handover-store.ts`. The membership writer never gains these
 * statements, and this one carries no predicate-wide update.
 */
export function getHandoverDatabase() {
  assertMembershipWritesAllowed();
  handoverGuarded ??= membershipConnection(primaryPool(), HANDOVER_WRITER);
  handoverWriter ??= drizzle(handoverGuarded, { mode: "planetscale", schema });
  return handoverWriter;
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
