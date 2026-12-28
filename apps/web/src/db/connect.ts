import mysql from "mysql2/promise";
import { EventEmitter } from "node:events";
import { setTimeout as pause } from "node:timers/promises";

import { BUILD_OPEN, BUILD_WAIT_MS, turns } from "./build-turns";

/** The connect itself failed, so nothing was sent and another try is safe. A wrong
 * password, a refused address or a bad certificate has another code, and would fail
 * again. */
const LOST_CONNECTS = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "PROTOCOL_CONNECTION_LOST",
]);

/** `limitMs` is mysql2's `connectTimeout`: how long the server may take to say its
 * first word, name lookup included. After that word mysql2 waits without a limit. */
export type ConnectTry = { limitMs: number; pauseMs: number };

/** A visitor waits, so all three together stay under the 10 seconds mysql2 alone
 * would give one try. The limits grow for a server that is only slow. */
export const LIVE_TRIES: readonly ConnectTry[] = [
  { limitMs: 2000, pauseMs: 100 },
  { limitMs: 3000, pauseMs: 300 },
  { limitMs: 4000, pauseMs: 0 },
];

/** `next build` gives a page one attempt, so one lost connect stops the deploy. Nobody
 * waits for the page: at most 38 seconds. Next gives up on a cached read after 54. */
export const BUILD_TRIES: readonly ConnectTry[] = [
  { limitMs: 10_000, pauseMs: 1000 },
  { limitMs: 10_000, pauseMs: 3000 },
  { limitMs: 10_000, pauseMs: 0 },
];

const building = () => process.env["NEXT_PHASE"] === "phase-production-build";

function lostConnect(error: unknown): string | null {
  const code = error instanceof Error && "code" in error ? error.code : null;
  return typeof code === "string" && LOST_CONNECTS.has(code) ? code : null;
}

/** Up to twice the pause, so pages that failed together don't all come back at once.
 * Not `Math.random()`: under Cache Components, Next stops a prerender that calls it. */
const spread = (ms: number) => ms * (1 + ((performance.now() * 1000) % 1));

const takeBuildTurn = turns(BUILD_OPEN, BUILD_WAIT_MS, () =>
  console.warn(
    `[egghead-db] warning=build-turn-skipped ${JSON.stringify({ waitedMs: BUILD_WAIT_MS })}`,
  ),
);

/** Runs `closed` once the connection's socket is gone, whoever closed it. */
function whenClosed(connection: mysql.Connection, closed: () => void) {
  // The types leave out both the connection inside this one and its socket.
  const inner: unknown = Reflect.get(connection, "connection");
  const socket: unknown = inner instanceof EventEmitter && Reflect.get(inner, "stream");
  // Without a socket to listen to, nobody is made to wait for it.
  if (socket instanceof EventEmitter) socket.once("close", closed);
  else closed();
}

/** Open a connection, and try again if the connect is lost. In a build it waits its
 * turn first, and keeps it until the connection is closed. */
export async function connectMysql(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  if (!building()) return connectWithRetries(options, LIVE_TRIES);
  const giveBack = await takeBuildTurn();
  try {
    const connection = await connectWithRetries(options, BUILD_TRIES);
    whenClosed(connection, giveBack);
    return connection;
  } catch (error) {
    giveBack();
    throw error;
  }
}

/** The retries end before the first statement, so no statement is ever sent twice. */
export async function connectWithRetries(
  options: mysql.ConnectionOptions,
  tries: readonly ConnectTry[],
): Promise<mysql.Connection> {
  const [next, ...later] = tries;
  if (!next) throw new Error("A connect needs at least one try");
  try {
    return await mysql.createConnection({ ...options, connectTimeout: next.limitMs });
  } catch (error) {
    const code = lostConnect(error);
    if (!code || later.length === 0) throw error;
    // The code only: a driver's message can carry the address or the user.
    console.warn(
      `[egghead-db] warning=connect-retry ${JSON.stringify({ code, left: later.length, build: building() })}`,
    );
  }
  await pause(spread(next.pauseMs));
  return connectWithRetries(options, later);
}
