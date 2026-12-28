import mysql from "mysql2/promise";
import { connect as openSocket, type Socket } from "node:net";
import { setTimeout as pause } from "node:timers/promises";

import { BUILD_OPEN, BUILD_WAIT_MS, turns } from "./build-turns";
import { endForSure } from "./close-connection";

/** The connect itself was lost, so no statement was sent and another try is safe. A
 * wrong password, an unknown database or a bad certificate has another code, and would
 * fail again. */
const LOST_CONNECTS = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
]);

/** `limitMs` is mysql2's `connectTimeout`: how long the server may take to say its
 * first word, name lookup included. After that word mysql2 waits without a limit, so
 * `budgetMs` ends the whole connect: all tries, their pauses and the login. */
type ConnectPlan = {
  tries: ReadonlyArray<{ limitMs: number; pauseMs: number }>;
  budgetMs: number;
};

/** A visitor waits, so all three together stay under the 10 seconds mysql2 alone
 * would give one try. The last one is for a server that is only slow. */
export const LIVE_PLAN: ConnectPlan = {
  tries: [
    { limitMs: 2000, pauseMs: 100 },
    { limitMs: 2000, pauseMs: 300 },
    { limitMs: 5000, pauseMs: 0 },
  ],
  budgetMs: 10_000,
};

/** `next build` gives a page one attempt, so one lost connect stops the deploy. Nobody
 * waits for the page: at most 38 seconds for a server that never answers. Next gives up
 * on a cached read after 54. */
export const BUILD_PLAN: ConnectPlan = {
  tries: [
    { limitMs: 10_000, pauseMs: 1000 },
    { limitMs: 10_000, pauseMs: 3000 },
    { limitMs: 10_000, pauseMs: 0 },
  ],
  budgetMs: 38_000,
};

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

/** Open a connection, and try again if the connect is lost. In a build it waits its
 * turn first, and keeps it until the connection is closed. */
export async function connectMysql(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  if (!building()) {
    const connection = await connectWithRetries(options, LIVE_PLAN);
    endForSure(connection, () => {});
    return connection;
  }
  const giveBack = await takeBuildTurn();
  try {
    const connection = await connectWithRetries(options, BUILD_PLAN);
    endForSure(connection, giveBack);
    return connection;
  } catch (error) {
    giveBack();
    throw error;
  }
}

/** Not one of the codes that are tried again. A new one each time: mysql2 writes a code of its
 * own into the one its socket gets. */
const tooLong = () =>
  Object.assign(new Error("The database login took too long"), { code: "DATABASE_LOGIN_TOO_LONG" });

/** The retries end before the first statement, so no statement is ever sent twice. */
export async function connectWithRetries(
  options: mysql.ConnectionOptions,
  { tries, budgetMs }: ConnectPlan,
): Promise<mysql.Connection> {
  let socket: Socket | undefined;
  const over = new AbortController();
  const limit = setTimeout(() => {
    over.abort();
    console.warn(
      `[egghead-db] warning=login-too-long ${JSON.stringify({ limitMs: budgetMs, build: building() })}`,
    );
    // Never without an error, see `closeNow`.
    socket?.destroy(tooLong());
  }, budgetMs);
  /** As mysql2 opens it, with the address it worked out: `options` may hold a `uri` instead. It
   * asks once for each connection, and keeps this one to itself. */
  const stream = ({ config: { host, port } }: { config: { host: string; port: number } }) => {
    socket = openSocket({ host, port, noDelay: true, keepAlive: true });
    return socket;
  };
  const connect = async (index: number): Promise<mysql.Connection> => {
    const now = tries[index];
    if (!now) throw new Error("A connect needs at least one try");
    if (over.signal.aborted) throw tooLong();
    try {
      return await mysql.createConnection({ ...options, stream, connectTimeout: now.limitMs });
    } catch (error) {
      if (over.signal.aborted) throw tooLong();
      const code = lostConnect(error);
      const left = tries.length - index - 1;
      if (!code || left === 0) throw error;
      // The code only: a driver's message can carry the address or the user.
      console.warn(
        `[egghead-db] warning=connect-retry ${JSON.stringify({ code, left, build: building() })}`,
      );
    }
    // The limit ends a pause early, and then the next try says so.
    await pause(spread(now.pauseMs), undefined, { signal: over.signal }).catch(() => undefined);
    return connect(index + 1);
  };
  try {
    return await connect(0);
  } finally {
    clearTimeout(limit);
  }
}
