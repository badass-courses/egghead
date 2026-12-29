import type { PoolConnection } from "mysql2";

import { closeInnerNow, socketOf } from "./close-connection";

/** `database`: when PlanetScale ends a statement itself, reads and writes alike. Less than the 20
 * seconds it gives a transaction. `ours`: how long we wait for a word from the server. That is
 * for a dead network, where the database's answer never arrives. */
export const QUERY_LIMITS = { database: 15_000, ours: 18_000 };

/** On the process, not in this file: Next may load it once for the start and once for a route. */
const ON = Symbol.for("egghead.query-limits");

/** Turn the limits on for every pool of this process. Only the website does. An import or
 * another script may need longer, and never calls this. */
export function limitQueries(limits: typeof QUERY_LIMITS | null = QUERY_LIMITS) {
  Reflect.set(globalThis, ON, limits);
}

function limitsInUse(): typeof QUERY_LIMITS | null {
  const limits: unknown = Reflect.get(globalThis, ON);
  if (!(limits instanceof Object) || !("database" in limits) || !("ours" in limits)) return null;
  const { database, ours } = limits;
  return typeof database === "number" && typeof ours === "number" ? { database, ours } : null;
}

/** PlanetScale's own word that a statement ran into its limit. */
const CUT_BY_DATABASE = 3024;

/**
 * Puts the limits on each new connection of a pool.
 *
 * After a cut the connection is closed at once, before the caller hears of it. PlanetScale ends
 * the transaction with the statement, but the statement after the next would run outside of it
 * and be kept. On a closed connection nothing can follow.
 */
export function queryLimiter(pool: string, planetScale: boolean) {
  let refused = false;
  return (connection: PoolConnection) => {
    const limits = limitsInUse();
    const socket = socketOf(connection);
    const addCommand: unknown = Reflect.get(connection, "addCommand");
    if (!limits || !socket || typeof addCommand !== "function") return;

    let heardAt = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const heard = () => {
      heardAt = performance.now();
      timer ??= setTimeout(quiet, limits.ours).unref();
      timer.refresh();
    };
    const cut = (by: "database" | "us") => {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - heardAt);
      console.warn(`[egghead-db] warning=query-cut ${JSON.stringify({ by, pool, ms })}`);
      closeInnerNow(connection);
    };
    const waiting = () => Boolean(Reflect.get(connection, "_command"));
    const quiet = () => {
      const before = heardAt;
      // An instance that was frozen wakes up late, maybe with the answer already here. That is
      // read before this runs.
      setImmediate(() => {
        if (heardAt === before && waiting()) cut("us");
      });
    };

    // From now on. While this runs the login still counts as a statement, and the first real one
    // is sent right behind it.
    heard();
    socket.on("data", heard);
    socket.once("close", () => clearTimeout(timer));
    // Every statement goes through here, prepared ones and those of a transaction too.
    Reflect.set(connection, "addCommand", (command: object) => {
      const onResult: unknown = Reflect.get(command, "onResult");
      if (typeof onResult === "function")
        Reflect.set(command, "onResult", (...result: unknown[]) => {
          const [error] = result;
          if (error instanceof Error && "errno" in error && error.errno === CUT_BY_DATABASE)
            cut("database");
          Reflect.apply(onResult, command, result);
        });
      if (!waiting()) heard();
      return Reflect.apply(addCommand, connection, [command]);
    });

    // Plain MySQL doesn't know it. First in line, before the pool's owner sends anything.
    if (!planetScale) return;
    connection.query(`SET query_timeout = ${limits.database}`, (error) => {
      // Never a reason to have no database. A connection that is lost says so itself.
      if (!error || error.fatal || refused) return;
      refused = true;
      console.warn(
        `[egghead-db] warning=query-limit-refused ${JSON.stringify({ pool, errno: error.errno })}`,
      );
    });
  };
}
