import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type mysql from "mysql2/promise";

import { closeNow } from "../db/close-connection";
import { createPool } from "../db/create-pool";
import {
  assertLocalDockerDatabaseUrl,
  getEggheadMysqlPool,
  mysqlConnectionOptionsFromUrl,
} from "../db/local-docker";
import { openWriterPool, WRITER_LIMITS } from "../db/writer-login";
import { getEggheadRuntime } from "../runtime";

/** The list's own tables, the only ones this login may write. */
const WRITTEN = ["egghead_MarketingOptOut", "egghead_MarketingSavedChoice"];
/** Read or locked to decide what may be saved. */
const NAMED = new Set([
  ...WRITTEN,
  "egghead_User",
  "egghead_ErasureSuppression",
  "egghead_MemberEmailChange",
  // For the unsubscribe links in mail from the old site.
  "egghead_MarketingDeliveryLink",
  "egghead_LegacyIdentityIndexLock",
]);
const TRANSACTION = new Set([
  "set transaction isolation level read committed",
  "begin",
  "commit",
  "rollback",
]);
/** A name after one of these words is a table. `for update` and `on duplicate key update` aren't. */
const TABLE = /\b(?:from|join|into|(?<!\b(?:for|key) )update) ([^\s()]+)/gi;
const WRITE = /^(?:insert into (\w+) ?\(|update (\w+) set .+ where )/i;

/** One statement, on the list's tables. An update needs a condition, and nothing here deletes. */
export function allowedListStatement(statement: string) {
  const sql = statement
    .replaceAll(/'[^']*'/g, "?")
    .replaceAll("`", "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (TRANSACTION.has(sql)) return true;
  if (/['";#]|--|\/\*/.test(sql)) return false;
  const tables = [...sql.matchAll(TABLE)].map(([, name = ""]) => name);
  const ours = sql.match(/\begghead_\w+/gi) ?? [];
  if (!tables.length || ![...tables, ...ours].every((name) => NAMED.has(name))) return false;
  if (/^select /i.test(sql)) return true;
  const write = WRITE.exec(sql);
  return WRITTEN.includes(write?.[1] ?? write?.[2] ?? "");
}

/** Drizzle sends these before its own cleanup starts, or as the cleanup. If one fails, the
 * connection would never come back to the pool, or come back with a transaction still open. A
 * failed `commit` isn't here: Drizzle's rollback follows it and needs the connection. */
const LEAVES_IT_UNCLEAN = /^(?:set|start|begin|rollback)\b/i;

const textOf = (statement: unknown) => {
  const sql = statement instanceof Object && "sql" in statement ? statement.sql : statement;
  return typeof sql === "string" ? sql : "";
};

/** Only what Drizzle needs of the driver. A transaction's connection has the same checks. */
function listConnection<T extends mysql.Pool | mysql.PoolConnection>(target: T): T {
  return new Proxy<T>(Object.freeze(Object.create(null)), {
    // Drizzle takes a pool for a pool because it has this property.
    has: (_facade, property) => property === "getConnection" && "getConnection" in target,
    get(_facade, property) {
      if (property === "constructor") return target.constructor;
      if (property === "getConnection" && "getConnection" in target)
        return async () => listConnection(await target.getConnection());
      if (property === "release" && "release" in target) return () => target.release();
      if (property === "query")
        return async (...asked: Parameters<typeof target.query>) => {
          const sql = textOf(asked[0]);
          try {
            if (!allowedListStatement(sql)) throw new Error("Statement outside the marketing list");
            return await target.query(...asked);
          } catch (error) {
            // Closed, it leaves the pool, and a later release does nothing.
            if ("release" in target && LEAVES_IT_UNCLEAN.test(sql)) closeNow(target);
            throw error;
          }
        };
      return undefined;
    },
  });
}

/** Set only where the pool is this module's own. The shared one ends with the site's. */
let own: mysql.Pool | undefined;
let database: MySql2Database | undefined;

/** Local runs share the disposable database, unless a test sets a login of its own. */
function listPool() {
  const raw = process.env["MARKETING_LIST_DATABASE_URL"];
  if (getEggheadRuntime() !== "local")
    own = openWriterPool(
      "MARKETING_LIST_DATABASE_URL",
      "marketing-list",
      "Marketing list configuration is unavailable",
    );
  else if (raw) {
    assertLocalDockerDatabaseUrl(raw);
    own = createPool({ ...mysqlConnectionOptionsFromUrl(raw), ...WRITER_LIMITS }, "marketing-list");
  }
  return own ?? getEggheadMysqlPool();
}

/**
 * For everything that saves a refusal or a return to our mail, or locks one. The
 * site's own login can only read, and MySQL needs more than that for a lock too.
 * Never fall back to it: a refusal would be lost.
 */
export function getMarketingListDatabase(): MySql2Database {
  if (database) return database;
  try {
    database = drizzle(listConnection(listPool()));
    return database;
  } catch (error) {
    console.error("marketing_list_login count=1 alert=marketing-list-login");
    throw error;
  }
}

/** So a script can exit. Safe to call twice. */
export async function closeMarketingListDatabase(): Promise<void> {
  const open = own;
  own = undefined;
  database = undefined;
  if (open) await open.end();
}
