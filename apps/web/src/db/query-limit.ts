import type { Connection } from "mysql2";

import { getEnv } from "../env";
import { closeInnerNow, socketOf } from "./close-connection";

/** `database`: when PlanetScale ends a statement itself, reads and writes alike. Less than the 20
 * seconds it gives a transaction. `ours`: how long we wait for a word from the server. That is
 * for a dead network, where the database's answer never arrives. */
export const QUERY_LIMITS = { database: 15_000, ours: 18_000 };

/** On the process, not in this file: Next may load it once for the start and once for a route. */
const ON = Symbol.for("egghead.query-limits");

/** Turn the limits on for every connection of this process. Only the website does. An import or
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

/** How Vitess says that it ended a statement or a whole transaction: a time ran out, the
 * transaction was already ended, or the call was given up. PlanetScale sends all three as 1105,
 * its number for any error of its own, and only the text tells them from the others. */
const ENDED = /\bcode = (DeadlineExceeded|Aborted|Canceled)\b/;

/** It had no room for the statement, and gave up the transaction with it. This one comes with
 * several numbers, so only the text counts. */
const NO_ROOM = /\bcode = (ResourceExhausted)\b/;

/** PlanetScale's number for any error that MySQL doesn't have. */
const isErrorOfItsOwn = (error: unknown): error is Error =>
  error instanceof Error && "errno" in error && error.errno === 1105;

/** What the database ended the work with, or null for any other error. A wrong table name keeps
 * its connection. So does a deadlock, which has its own number: its transaction is gone as well,
 * but whoever runs one stops at the first error, and some try again after a rollback. */
function endedByDatabase(error: unknown): string | null {
  if (!(error instanceof Error) || !("errno" in error)) return null;
  // Other versions of MySQL and Vitess have numbers for it.
  if (error.errno === 3024 || error.errno === 1317) return String(error.errno);
  const [, word] =
    NO_ROOM.exec(error.message) ??
    (isErrorOfItsOwn(error) ? ENDED.exec(error.message) : null) ??
    [];
  return word ?? null;
}

/** The other words Vitess has for an error. */
const OTHER_WORD =
  /\bcode = (AlreadyExists|DataLoss|FailedPrecondition|Internal|InvalidArgument|NotFound|OutOfRange|PermissionDenied|Unauthenticated|Unavailable|Unimplemented|Unknown)\b/;

/** At PlanetScale's usual address, for a connection of a pool or one of its own. */
export const atPlanetScale = ({ host }: { host?: string | undefined }) =>
  host?.endsWith(".connect.psdb.cloud") ?? false;

/** An instance that was frozen for a while runs its timers late. From this much on it isn't
 * just busy, and its connections have a moment more: the answer may only be coming in now. */
const LATE_MS = 1000;
const WAKE_UP_MS = 2000;

/** How long one of PlanetScale's own errors is not named again. In a bad minute every
 * statement may fail with the same one. */
export const SAY_AGAIN_MS = 60_000;

/**
 * Puts the limits on each new connection of a pool, or on those that have no pool. `pool` is
 * what the log calls them.
 *
 * After a cut the connection is closed at once, before the caller hears of it. PlanetScale ends
 * the transaction with the statement, but the next statement would run outside of it and be
 * kept. On a closed connection nothing can follow.
 */
export function queryLimiter(pool: string) {
  const warned = new Set<string>();
  const said = new Map<string | undefined, number>();
  const saidLately = (word: string | undefined) => {
    const now = performance.now();
    if (now - (said.get(word) ?? -Infinity) < SAY_AGAIN_MS) return true;
    said.set(word, now);
    return false;
  };
  const warnOnce = (name: string, detail: object) => {
    if (!warned.has(name)) console.warn(`[egghead-db] warning=${name} ${JSON.stringify(detail)}`);
    warned.add(name);
  };
  return (connection: Connection, planetScale: boolean) => {
    const limits = limitsInUse();
    const socket = socketOf(connection);
    const addCommand: unknown = Reflect.get(connection, "addCommand");
    if (!limits || !socket || typeof addCommand !== "function") return;

    let heardAt = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let wakingUp: NodeJS.Timeout | undefined;
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(wakingUp);
    };
    const heard = () => {
      clearTimeout(wakingUp);
      heardAt = performance.now();
      timer ??= setTimeout(() => quiet(heardAt, heardAt + limits.ours), limits.ours).unref();
      timer.refresh();
    };
    const cut = (by: "database" | "us", code?: string) => {
      stop();
      const ms = Math.round(performance.now() - heardAt);
      console.warn(`[egghead-db] warning=query-cut ${JSON.stringify({ by, pool, ms, code })}`);
      closeInnerNow(connection);
    };
    const waiting = () => Boolean(Reflect.get(connection, "_command"));
    /** Nothing was heard after `since`, and at `due` that was too long. */
    const quiet = (since: number, due: number) => {
      const now = performance.now();
      if (now - due > LATE_MS) {
        wakingUp = setTimeout(quiet, WAKE_UP_MS, since, now + WAKE_UP_MS).unref();
        return;
      }
      // Late by less, the answer may be here already. That is read before this runs.
      setImmediate(() => {
        if (heardAt === since && waiting()) cut("us");
      });
    };

    // From now on. While this runs the login still counts as a statement, and the first real one
    // is sent right behind it.
    heard();
    socket.on("data", heard);
    socket.once("close", stop);

    if (planetScale) {
      // First in line, before anybody else sends anything. And before the change below: whatever
      // the answer is, it never closes the connection.
      connection.query(`SET query_timeout = ${limits.database}`, (error) => {
        // Never a reason to have no database. A connection that is lost says so itself.
        if (error && !error.fatal) warnOnce("query-limit-refused", { pool, errno: error.errno });
      });
    } else if (getEnv("EGGHEAD_RUNTIME") === "production") {
      // Plain MySQL doesn't know it. On the live site that would be a surprise.
      warnOnce("query-limit-unknown-host", { pool });
    }

    // From now on every statement goes through here, prepared ones and those of a transaction too.
    Reflect.set(connection, "addCommand", (command: object) => {
      const onResult: unknown = Reflect.get(command, "onResult");
      if (typeof onResult === "function")
        Reflect.set(command, "onResult", (...result: unknown[]) => {
          const code = endedByDatabase(result[0]);
          // The text of the error names the database's inside. It stays out of the log.
          if (code) cut("database", code);
          else if (isErrorOfItsOwn(result[0])) {
            const word = OTHER_WORD.exec(result[0].message)?.[1];
            if (!saidLately(word))
              console.warn(
                `[egghead-db] warning=query-error-1105 ${JSON.stringify({ pool, code: word })}`,
              );
          }
          Reflect.apply(onResult, command, result);
        });
      if (!waiting()) heard();
      return Reflect.apply(addCommand, connection, [command]);
    });
  };
}
