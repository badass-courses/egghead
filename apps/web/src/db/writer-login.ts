import type mysql from "mysql2/promise";

import { WEB_PROJECT } from "../subscriptions/production";
import { createPool } from "./create-pool";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "./local-docker";
import { sameMysqlTarget } from "./mysql-target";

/** Every setting of the site that holds a database login. A writer shares its own with none. */
const LOGINS = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "GRANT_WRITER_DATABASE_URL",
  "GRANT_MAP_PROVISION_DATABASE_URL",
  "GRANT_PS_SMOKE_DATABASE_URL",
  "MARKETING_LIST_DATABASE_URL",
  "PROGRESS_WRITER_DATABASE_URL",
  "RENEWAL_DATABASE_URL",
  "RENEWAL_READER_DATABASE_URL",
  "STRIPE_SHADOW_DATABASE_URL",
  "SUBSCRIPTION_WRITER_DATABASE_URL",
] as const;

/** Production only, with the host and database name the site reads, and a login
 * of its own. It can only see the logins set in this deployment, and an address
 * does not say which branch a login opens.
 */
function writerOptions(
  setting: (typeof LOGINS)[number],
  env: NodeJS.ProcessEnv,
): mysql.PoolOptions {
  const raw = env[setting] ?? "";
  const writer = new URL(raw);
  const reader = new URL(env["DATABASE_URL"] ?? "");
  // One that can't be read is nobody's login. A typo in it must not stop this writer.
  const taken = LOGINS.filter((name) => name !== setting)
    .map((name) => env[name] ?? "")
    .filter((other) => URL.canParse(other))
    .map((other) => new URL(other).username);
  if (
    assertDatabaseUrlForRuntime(raw).runtime !== "production" ||
    env["VERCEL_ENV"] !== "production" ||
    env["VERCEL_PROJECT_ID"] !== WEB_PROJECT ||
    env["EGGHEAD_DB_READ_ONLY"] ||
    !writer.username ||
    !writer.password ||
    !sameMysqlTarget(writer, reader) ||
    taken.includes(writer.username)
  )
    throw new Error("refused");
  return {
    ...mysqlConnectionOptionsFromUrl(raw),
    database: "@primary",
    timezone: "Z",
    connectionLimit: 4,
    connectTimeout: 5_000,
    queueLimit: 50,
    multipleStatements: false,
  };
}

/** A small pool on the primary, in UTC. `refused` is all that anyone hears of a
 * setting that is missing or wrong: even a URL parser's error can contain the password.
 */
export function openWriterPool(
  setting: (typeof LOGINS)[number],
  name: string,
  refused: string,
): mysql.Pool {
  let options: mysql.PoolOptions;
  try {
    options = writerOptions(setting, process.env);
  } catch {
    throw new Error(refused);
  }
  const pool = createPool(options, name);
  pool.pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (error) connection.destroy();
    });
  });
  return pool;
}
