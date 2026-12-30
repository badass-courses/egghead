import { execFile } from "node:child_process";
import dns from "node:dns";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { setImmediate as nextRound, setTimeout as pause } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import mysql2 from "mysql2";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GET as health } from "../../src/app/api/health/db/route";
import { BUILD_OPEN, BUILD_WAIT_MS, turns } from "../../src/db/build-turns";
import { GOODBYE_MS, socketOf } from "../../src/db/close-connection";
import { BUILD_PLAN, LIVE_PLAN, connectMysql, connectWithRetries } from "../../src/db/connect";
import { POOL_LOGIN_MS, createPool } from "../../src/db/create-pool";
import { closeEggheadMysqlPool, createEggheadMysqlConnection } from "../../src/db/local-docker";
import { QUERY_LIMITS, SAY_AGAIN_MS, limitQueries } from "../../src/db/query-limit";
import { progressTransaction } from "../../src/progress/progress-writer";
import { retryIdentityWrite } from "../../src/signup/native-signup-intent-store";
import { retryLockConflicts } from "../../src/subscriptions/store";

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));

// A lost connect gets two more tries. The server here is a real one on a real port, so
// mysql2 and the network decide what each failure looks like.

type Answer =
  | "greet"
  | "quiet login"
  | "silent"
  | "hang up"
  | "stall"
  | "bad tls"
  | "tls"
  | "tls, quiet login"
  | "tls, refuse"
  | "refuse";
const PASSWORD = "synthetic";
const plan = (...limits: number[]) => ({
  tries: limits.map((limitMs) => ({ limitMs, pauseMs: 1 })),
  budgetMs: 15_000,
});
/** Short pauses, and time enough for a server that answers on a busy machine. */
const quick = plan(5000, 5000, 5000);
/** TLS without a certificate, so no key has to stand here. */
const ANONYMOUS = {
  ciphers: "AECDH-AES256-SHA:@SECLEVEL=0",
  maxVersion: "TLSv1.2",
  rejectUnauthorized: false,
} as const;
const open: Array<{ server: Server; sockets: Set<Socket> }> = [];
let warnings: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  limitQueries(null);
  Reflect.set(dns, "lookup", lookup);
  await Promise.all(
    open.splice(0).map(async ({ server, sockets }) => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((done) => server.close(done));
    }),
  );
});

/** A MySQL greeting that offers TLS, for a client that insists on it. */
function tlsGreeting() {
  const body = Buffer.concat([
    Buffer.from([10]),
    Buffer.from("8.0.0-test\0"),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from("abcdefgh\0"),
    // Protocol 4.1, TLS, secure connection and plugin auth.
    Buffer.from([0x00, 0x8a, 0xff, 0x02, 0x00, 0x08, 0x00, 21]),
    Buffer.alloc(10),
    Buffer.from("abcdefghijkl\0"),
    Buffer.from("mysql_native_password\0"),
  ]);
  return Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]);
}

/** The server's word that it won't. It says so and leaves the connection open. */
function refusal(number: number, code: number, message: string) {
  const body = Buffer.concat([Buffer.from([0xff, code & 0xff, code >> 8]), Buffer.from(message)]);
  return Buffer.concat([Buffer.from([body.length, 0, 0, number]), body]);
}

/** Takes the login over TLS, whoever it is, and closes at the next word, or says nothing more:
 * from the login on, or after it. Or refuses the login. */
function greetOverTls(
  socket: Socket,
  quiet: false | "login" | "statement" | "refuse",
  login: () => void,
) {
  socket.write(tlsGreeting());
  socket.once("data", (asked: Buffer) => {
    socket.pause();
    // The wish for TLS is one packet of 36 bytes. The rest is TLS already.
    if (asked.length > 36) socket.unshift(asked.subarray(36));
    const secure = new TLSSocket(socket, { isServer: true, ...ANONYMOUS });
    secure.on("error", () => {});
    secure.once("data", () => {
      login();
      if (quiet === "refuse") secure.write(refusal(3, 1045, "#28000Access denied"));
      if (quiet === "login" || quiet === "refuse") return;
      secure.write(Buffer.from([7, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0]));
      secure.once("data", () => {
        if (!quiet) secure.end();
      });
    });
  });
}

/** A number alone, or the text with it. */
type SyntheticError = number | { code: number; message: string };

/** Answers each connect as told, and the last way from then on. */
async function database(...answers: Answer[]) {
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  /** What the server does with a statement. */
  const behaviour = {
    dropStatements: false,
    ignoreGoodbye: false,
    ignoreStatements: false,
    /** The error that answers a statement with this in it. */
    errors: new Map<string, SyntheticError>(),
  };
  let connects = 0;
  /** Clients that answered a greeting the server then says nothing to. */
  let unanswered = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("end", () => {
      if (!behaviour.ignoreGoodbye) socket.end();
    });
    const answer = answers[Math.min(connects, answers.length - 1)];
    connects += 1;
    if (answer === "silent") return;
    if (answer === "quiet login") {
      socket.write(tlsGreeting());
      socket.once("data", () => (unanswered += 1));
      return;
    }
    if (answer === "refuse") {
      // In place of a greeting.
      socket.write(refusal(0, 1040, "Too many connections"));
      return;
    }
    if (answer === "hang up") {
      socket.end();
      return;
    }
    if (answer === "tls") {
      greetOverTls(socket, behaviour.ignoreStatements && "statement", () => {});
      return;
    }
    if (answer === "tls, quiet login") {
      greetOverTls(socket, "login", () => (unanswered += 1));
      return;
    }
    if (answer === "tls, refuse") {
      greetOverTls(socket, "refuse", () => {});
      return;
    }
    if (answer === "stall") {
      socket.write(tlsGreeting());
      setTimeout(() => socket.end(), 400);
      return;
    }
    if (answer === "bad tls") {
      socket.write(tlsGreeting());
      socket.once("data", () => socket.write("this is not TLS"));
      return;
    }
    const connection = mysql2.createConnection(
      Object.assign({ stream: socket }, { isServer: true }),
    );
    connection.on("error", () => {});
    connection.on("quit", () => {
      if (!behaviour.ignoreGoodbye) socket.end();
    });
    const run = (sql: string) => {
      statements.push(sql);
      const error = [...behaviour.errors].find(([part]) => sql.includes(part))?.[1];
      if (typeof error === "number") connection.writeError({ code: error, message: "synthetic" });
      else if (error) connection.writeError(error);
      else if (behaviour.dropStatements) socket.destroy();
      else if (!behaviour.ignoreStatements) connection.writeOk();
    };
    // The driver's server side announces a SET as if it were a prepared statement.
    for (const event of ["query", "stmt_prepare"]) connection.on(event, run);
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: "8.0.0-test",
      connectionId: connects,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xff_f7_ff,
      authCallback: (
        login: { authToken: Buffer },
        reply: (error: null, refusal?: { code: number; message: string }) => void,
      ) => {
        reply(
          null,
          login.authToken.length === 0 ? { code: 1045, message: "Access denied" } : undefined,
        );
      },
    });
  });
  const listen = async (port = 0) => {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    return address.port;
  };
  open.push({ server, sockets });
  /** The server resets the connection it has had longest, without a goodbye. */
  const dropOldest = () => [...sockets].find((socket) => !socket.destroyed)?.resetAndDestroy();
  /** Nothing more is read, as if the network were gone. */
  const goDeaf = () => {
    for (const socket of sockets) socket.pause();
  };
  /** How many of the first clients still have their end open. One that only said goodbye takes
   * these bytes. One that is gone answers the first ones with a reset, and the second fail.
   * No proof over TLS: there the bytes themselves can make a client hang up. */
  const stillThere = async (first = sockets.size, rounds = 20): Promise<number> => {
    const left = [...sockets].slice(0, first).filter((socket) => !socket.destroyed);
    if (!left.length || !rounds) return left.length;
    for (const socket of left) socket.write("anyone?");
    await pause(50);
    return stillThere(first, rounds - 1);
  };
  /** Bytes to the client that connected last, and nothing else around them. */
  const send = (...bytes: number[]) => [...sockets].at(-1)?.write(Buffer.from(bytes));
  return {
    listen,
    statements,
    send,
    behaviour,
    connects: () => connects,
    unanswered: () => unanswered,
    goDeaf,
    dropOldest,
    stillThere,
    server,
  };
}

const options = (port: number, change: mysql.ConnectionOptions = {}) => ({
  host: "127.0.0.1",
  port,
  user: "synthetic-user",
  password: PASSWORD,
  database: "connect_test",
  ...change,
});
const point = (port: number) =>
  vi.stubEnv("DATABASE_URL", `mysql://synthetic-user:${PASSWORD}@127.0.0.1:${port}/connect_test`);
const line = (code: string, left: number, build = false) => [
  `[egghead-db] warning=connect-retry ${JSON.stringify({ code, left, build })}`,
];

it("connects again when the server doesn't answer the first time", async () => {
  const db = await database("silent", "greet");
  const connection = await connectWithRetries(options(await db.listen()), plan(60, 5000, 5000));
  await connection.query("SELECT 1");
  connection.destroy();
  expect(db.connects()).toBe(2);
  expect(db.statements).toEqual(["SELECT 1"]);
  expect(warnings.mock.calls).toEqual([line("ETIMEDOUT", 2)]);
});

it("connects again when the server starts late", async () => {
  const db = await database("greet");
  // A port nothing listens on until the first try has failed.
  const port = await db.listen();
  await new Promise((done) => db.server.close(done));
  warnings.mockImplementationOnce(() => void db.listen(port));
  point(port);
  const connection = await createEggheadMysqlConnection();
  connection.destroy();
  expect(db.connects()).toBe(1);
  expect(warnings.mock.calls).toEqual([line("ECONNREFUSED", 2)]);
});

it("connects again when the server hangs up before the handshake is over", async () => {
  const db = await database("hang up", "hang up", "greet");
  point(await db.listen());
  const connection = await createEggheadMysqlConnection();
  connection.destroy();
  expect(db.connects()).toBe(3);
  expect(warnings.mock.calls).toEqual([
    line("PROTOCOL_CONNECTION_LOST", 2),
    line("PROTOCOL_CONNECTION_LOST", 1),
  ]);
});

it("gives up after three tries, with the driver's own error", async () => {
  const db = await database("silent");
  await expect(
    connectWithRetries(options(await db.listen()), plan(60, 60, 60)),
  ).rejects.toMatchObject({
    code: "ETIMEDOUT",
    message: "connect ETIMEDOUT",
  });
  expect(db.connects()).toBe(3);
  expect(warnings.mock.calls).toEqual([line("ETIMEDOUT", 2), line("ETIMEDOUT", 1)]);
});

it.each([
  ["a wrong password", "greet", { password: "" }, "ER_ACCESS_DENIED_ERROR"],
  ["broken TLS", "bad tls", { ssl: {} }, "HANDSHAKE_SSL_ERROR"],
  ["a server without TLS", "greet", { ssl: {} }, "HANDSHAKE_NO_SSL_SUPPORT"],
] as const)("doesn't try again after %s", async (_what, answer, change, code) => {
  const db = await database(answer);
  await expect(connectWithRetries(options(await db.listen(), change), quick)).rejects.toMatchObject(
    {
      code,
    },
  );
  expect(db.connects()).toBe(1);
  expect(warnings).not.toHaveBeenCalled();
});

it.each([
  ["ETIMEDOUT", 3],
  ["ECONNREFUSED", 3],
  ["ECONNRESET", 3],
  ["EHOSTUNREACH", 3],
  ["ENETUNREACH", 3],
  ["EAI_AGAIN", 3],
  ["EPIPE", 3],
  ["PROTOCOL_CONNECTION_LOST", 3],
  ["ENOTFOUND", 1],
  ["ER_ACCESS_DENIED_ERROR", 1],
  ["ER_BAD_DB_ERROR", 1],
  ["ER_CON_COUNT_ERROR", 1],
  ["HANDSHAKE_SSL_ERROR", 1],
])("%s: %i tries", async (code, tries) => {
  const connect = vi
    .spyOn(mysql, "createConnection")
    .mockRejectedValue(Object.assign(new Error("synthetic"), { code }));
  await expect(connectWithRetries(options(1), quick)).rejects.toMatchObject({ code });
  expect(connect).toHaveBeenCalledTimes(tries);
});

const TOO_LONG = { code: "DATABASE_LOGIN_TOO_LONG" };
const tooLongLine = (limitMs: number, build = false) => [
  `[egghead-db] warning=login-too-long ${JSON.stringify({ limitMs, build })}`,
];

it("ends all tries together at the limit, however the server spent the time", async () => {
  // It greets, so mysql2 waits without a limit. Then it says nothing, and hangs up.
  const db = await database("stall");
  const port = await db.listen();
  await expect(
    connectWithRetries(options(port), { ...quick, budgetMs: 300 }),
  ).rejects.toMatchObject(TOO_LONG);
  expect(db.connects()).toBe(1);
  expect(warnings.mock.calls).toEqual([tooLongLine(300)]);
  // The server hangs up after 400 ms. That leaves time for a second try, and that one is cut.
  await expect(
    connectWithRetries(options(port), { ...quick, budgetMs: 700 }),
  ).rejects.toMatchObject(TOO_LONG);
  expect(db.connects()).toBe(3);
  await expect(connectWithRetries(options(port), quick)).rejects.toMatchObject({
    code: "PROTOCOL_CONNECTION_LOST",
  });
  expect(db.connects()).toBe(6);
});

it("starts no try when the limit came during the pause", async () => {
  const db = await database("hang up", "greet");
  // Longer than a test may take, so the limit has to end the pause as well.
  const tries = [60_000, 0].map((pauseMs) => ({ limitMs: 5000, pauseMs }));
  await expect(
    connectWithRetries(options(await db.listen()), { tries, budgetMs: 1000 }),
  ).rejects.toMatchObject(TOO_LONG);
  expect(db.connects()).toBe(1);
  expect(warnings.mock.calls).toEqual([line("PROTOCOL_CONNECTION_LOST", 1), tooLongLine(1000)]);
});

it("a login that took its time leaves no limit behind", async () => {
  const db = await database("greet");
  const connection = await connectWithRetries(options(await db.listen()), {
    ...quick,
    budgetMs: 500,
  });
  await new Promise((done) => setTimeout(done, 600));
  await connection.query("SELECT 1");
  connection.destroy();
  expect(warnings).not.toHaveBeenCalled();
});

/** Only the clocks of this site. The network and mysql2 keep their own. */
const holdClocks = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
/** Real time, while the clocks are held. */
const until = async (ready: () => boolean): Promise<void> => {
  if (ready()) return;
  await pause(5);
  await until(ready);
};

/** So many connects arrive, and after a while there is still not one more. */
const only = async (db: { connects: () => number }, count: number) => {
  await until(() => db.connects() >= count);
  await pause(100);
  expect(db.connects()).toBe(count);
};

it.each(["", "?sslaccept=strict"])(
  "a login that goes quiet ends at the connect's own limit, and the connection is gone %s",
  async (tls) => {
    const db = await database("quiet login");
    db.behaviour.ignoreGoodbye = true;
    const port = await db.listen();
    vi.stubEnv("DATABASE_URL", `mysql://synthetic-user:${PASSWORD}@127.0.0.1:${port}/a_test${tls}`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    holdClocks();
    let status = 0;
    const asked = health().then((response) => (status = response.status));
    // The client has had the greeting, so mysql2's own limit is over.
    await until(() => db.unanswered() === 1);
    await vi.advanceTimersByTimeAsync(LIVE_PLAN.budgetMs - 1);
    await pause(50);
    expect(status).toBe(0);
    // Two seconds before the health check's own limit.
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(status).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    expect(log.mock.calls).toEqual([
      ['{"event":"health.db.failed","code":"DATABASE_LOGIN_TOO_LONG"}'],
    ]);
    expect(warnings.mock.calls).toEqual([tooLongLine(10_000)]);
    expect(db.connects()).toBe(1);
    expect(await db.stillThere()).toBe(0);
  },
);

it("a build's logins that go quiet end at the build's limit, and the next one gets a turn", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database(
    ...Array.from({ length: BUILD_OPEN }, () => "quiet login" as const),
    "greet",
  );
  const port = await db.listen();
  // The turns keep a clock of their own, so nobody goes ahead without one here.
  holdClocks();
  const quiet = Array.from({ length: BUILD_OPEN }, async () =>
    expect(connectMysql(options(port))).rejects.toMatchObject(TOO_LONG),
  );
  await until(() => db.unanswered() === BUILD_OPEN);
  const next = connectMysql(options(port));
  await vi.advanceTimersByTimeAsync(BUILD_PLAN.budgetMs - 1);
  await only(db, BUILD_OPEN);
  await vi.advanceTimersByTimeAsync(1);
  await Promise.all(quiet);
  (await next).destroy();
  expect(db.connects()).toBe(BUILD_OPEN + 1);
  expect(warnings.mock.calls).toEqual(quiet.map(() => tooLongLine(38_000, true)));
});

it("the health check closes a connection whose question hangs, and doesn't wait for a goodbye", async () => {
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  db.behaviour.ignoreStatements = true;
  point(await db.listen());
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  holdClocks();
  const asked = health();
  await until(() => db.statements.length === 1);
  await vi.advanceTimersByTimeAsync(12_000);
  expect((await asked).status).toBe(503);
  expect(await db.stillThere()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  // The test's server writes a line of its own.
  expect(log).toHaveBeenCalledWith('{"event":"health.db.failed","code":"NO_ANSWER_IN_TIME"}');
});

it.each([
  ["destroy", async (connection: mysql.Connection) => connection.destroy()],
  ["end", async (connection: mysql.Connection) => connection.end()],
])("leaves no clock running when the server answers our goodbye: %s", async (_, goodbye) => {
  const db = await database("greet");
  const port = await db.listen();
  holdClocks();
  const connection = await connectMysql(options(port));
  await goodbye(connection);
  await until(() => vi.getTimerCount() === 0);
  expect(await db.stillThere()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("a save that hangs loses its connection for good, and the next one gets its place", async () => {
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  db.behaviour.ignoreStatements = true;
  point(await db.listen());
  holdClocks();
  const saved = expect(progressTransaction(async () => "saved")).rejects.toThrow(
    "The progress database took too long",
  );
  await until(() => db.statements.length === 1);
  await vi.advanceTimersByTimeAsync(5000);
  await saved;
  vi.useRealTimers();
  expect(await db.stillThere()).toBe(0);
  db.behaviour.ignoreStatements = false;
  expect(await progressTransaction(async () => "saved")).toBe("saved");
  expect(db.connects()).toBe(2);
  db.behaviour.ignoreGoodbye = false;
  await closeEggheadMysqlPool();
});

/** The one error a caller gets, if any. */
const failure = async (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error,
  );
const cutLine = (by: string, code?: string, pool = "test") => {
  const [said] = warnings.mock.lastCall ?? [];
  const [, name, detail] = /^\[egghead-db\] warning=(\S+) (.+)$/.exec(String(said)) ?? [];
  expect([name, JSON.parse(detail ?? "null")]).toEqual([
    "query-cut",
    { by, pool, ms: expect.any(Number), ...(code ? { code } : {}) },
  ]);
};
/** Word for word what PlanetScale answers with, but for the name of the database. */
const planetScaleSays = (words: string) => ({
  code: 1105,
  message: `target: synthetic.-.primary: vttablet: rpc error: ${words}`,
});
const RAN_OUT = planetScaleSays("code = DeadlineExceeded desc = context deadline exceeded");
const NO_ROOM = planetScaleSays(
  "code = ResourceExhausted desc = transaction pool connection limit exceeded",
);
const TRANSACTION_ENDED = planetScaleSays(
  "code = Aborted desc = transaction 1700000000000000001: ended at 2026-01-01 00:00:00.000 UTC (exceeded timeout: 20s)",
);
const lookup = dns.lookup.bind(dns);
const toThisMachine = (
  _: string,
  { all }: { all?: boolean },
  done: (...answer: unknown[]) => void,
) => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4));
/** At PlanetScale's address, as far as anybody here can tell. */
const optionsAtPlanetScale = async (db: { listen: () => Promise<number> }) => {
  const port = await db.listen();
  Reflect.set(dns, "lookup", toThisMachine);
  return { ...options(port), host: "synthetic.connect.psdb.cloud" };
};
/** A pool of one. */
const planetScale = async (db: { listen: () => Promise<number> }) =>
  createPool({ ...(await optionsAtPlanetScale(db)), connectionLimit: 1 }, "test");
const SET_LIMIT = "SET query_timeout = 15000";

it("asks PlanetScale for its limit first on each connection, and nobody else", async () => {
  limitQueries();
  const db = await database("greet");
  const pool = await planetScale(db);
  pool.pool.on("connection", (connection) => connection.query("SET time_zone = '+00:00'"));
  await pool.query("SELECT 1");
  await pool.query("SELECT 2");
  expect(db.statements).toEqual([SET_LIMIT, "SET time_zone = '+00:00'", "SELECT 1", "SELECT 2"]);
  await pool.end();
  const plain = await database("greet");
  const other = createPool(options(await plain.listen()), "test");
  await other.query("SELECT 1");
  expect(plain.statements).toEqual(["SELECT 1"]);
  await other.end();
  expect(warnings).not.toHaveBeenCalled();
});

it("does nothing until the website turns it on", async () => {
  const db = await database("greet");
  const pool = await planetScale(db);
  holdClocks();
  await pool.query("SELECT 1");
  db.behaviour.ignoreStatements = true;
  let ended = false;
  const asked = failure(pool.query("SELECT 2")).finally(() => (ended = true));
  await until(() => db.statements.length === 2);
  await vi.advanceTimersByTimeAsync(600_000);
  await pause(50);
  expect([ended, db.statements]).toEqual([false, ["SELECT 1", "SELECT 2"]]);
  vi.useRealTimers();
  db.dropOldest();
  await asked;
  await pool.end();
});

it.each([
  ["on", undefined, [SET_LIMIT, "SELECT 1"]],
  ["on for a value nobody knows", "", [SET_LIMIT, "SELECT 1"]],
  ["off when it's told so", "off", ["SELECT 1"]],
])("the website turns it %s at its start, before anything can stop that", async (_, told, sent) => {
  vi.stubEnv("EGGHEAD_QUERY_LIMIT", told);
  vi.stubEnv("EGGHEAD_RUNTIME", "no such runtime");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { register } = await import("../../src/instrumentation");
  expect(register).toThrow();
  const db = await database("greet");
  const pool = await planetScale(db);
  await pool.query("SELECT 1");
  expect(db.statements).toEqual(sent);
  await pool.end();
});

it("goes on without the limit when it's refused, and says so once", async () => {
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("SET query_timeout", 1193);
  const pool = await planetScale(db);
  const first = await pool.getConnection();
  await first.query("SELECT 1");
  first.destroy();
  await pool.query("SELECT 2");
  expect(db.statements).toEqual([SET_LIMIT, "SELECT 1", SET_LIMIT, "SELECT 2"]);
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=query-limit-refused {"pool":"test","errno":1193}'],
  ]);
  await pool.end();
});

/** Two connections, one after the other. */
const twice = async (pool: ReturnType<typeof createPool>) => {
  const first = await pool.getConnection();
  await first.query("SELECT 1");
  first.destroy();
  await pool.query("SELECT 2");
  await pool.end();
};

it("says once for each pool when the live site's database isn't where it should be", async () => {
  limitQueries();
  const db = await database("greet");
  const port = await db.listen();
  await twice(createPool(options(port), "local"));
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  await twice(createPool(options(port), "one"));
  await twice(createPool(options(port), "two"));
  Reflect.set(dns, "lookup", toThisMachine);
  await twice(createPool({ ...options(port), host: "synthetic.connect.psdb.cloud" }, "right"));
  // No host and no address.
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=query-limit-unknown-host {"pool":"one"}'],
    ['[egghead-db] warning=query-limit-unknown-host {"pool":"two"}'],
  ]);
});

it.each([
  ["PlanetScale's limit for a statement", "query", RAN_OUT, "DeadlineExceeded"],
  ["PlanetScale's limit for a statement", "execute", RAN_OUT, "DeadlineExceeded"],
  ["PlanetScale's limit for a transaction", "query", TRANSACTION_ENDED, "Aborted"],
  ["PlanetScale's limit for a transaction", "execute", TRANSACTION_ENDED, "Aborted"],
  [
    "a call PlanetScale gave up",
    "query",
    planetScaleSays("code = Canceled desc = context canceled"),
    "Canceled",
  ],
  ["no room at PlanetScale", "query", NO_ROOM, "ResourceExhausted"],
  ["no room, with a number of its own", "execute", { ...NO_ROOM, code: 1203 }, "ResourceExhausted"],
  ["MySQL's own number for it", "query", { code: 3024, message: "synthetic" }, "3024"],
  ["Vitess' own number for it", "execute", { code: 1317, message: "synthetic" }, "1317"],
] as const)(
  "a statement the database ended is the last on its connection: %s, %s",
  async (_, way, says, word) => {
    limitQueries();
    const db = await database("greet");
    db.behaviour.errors.set("slow", says);
    const pool = await planetScale(db);
    const connection = await pool.getConnection();
    await connection.beginTransaction();
    const slow = failure(
      way === "query" ? connection.query("UPDATE slow") : connection.execute("UPDATE slow"),
    );
    // Sent without waiting for the one before, as code can do.
    const behind = failure(connection.query("UPDATE behind"));
    const next = pool.query("SELECT 'next'");
    expect(await slow).toMatchObject({ errno: says.code, message: says.message });
    expect(await failure(connection.rollback())).toBeInstanceOf(Error);
    expect(await failure(connection.query("COMMIT"))).toBeInstanceOf(Error);
    expect(await behind).toBeInstanceOf(Error);
    connection.release();
    // The pool has one place, and it is free again.
    await next;
    expect(db.connects()).toBe(2);
    expect(await db.stillThere(1)).toBe(0);
    expect(db.statements).toEqual([
      SET_LIMIT,
      "START TRANSACTION",
      "UPDATE slow",
      SET_LIMIT,
      "SELECT 'next'",
    ]);
    cutLine("database", word);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.lastCall)).not.toMatch(/target|vttablet|synthetic/);
    await pool.end();
  },
);

// A write that was cut may have been slow for a reason, and one we cut ourselves may be kept.
it.each([
  ["checkout and sign-up", "the database", retryIdentityWrite],
  ["checkout and sign-up", "us", retryIdentityWrite],
  ["delivery", "the database", retryLockConflicts],
  ["delivery", "us", retryLockConflicts],
])("%s doesn't write again after a cut by %s", async (_, by, retry) => {
  limitQueries({ database: QUERY_LIMITS.database, ours: 300 });
  const db = await database("greet");
  if (by === "the database") db.behaviour.errors.set("slow", RAN_OUT);
  const pool = await planetScale(db);
  await pool.query("SELECT 1");
  if (by === "us") db.behaviour.ignoreStatements = true;
  expect(await failure(retry(async () => pool.query("UPDATE slow")))).toMatchObject(
    retry === retryIdentityWrite
      ? { name: "NativeSignupStoreError" }
      : by === "us"
        ? { code: "CONNECTION_CLOSED_HERE" }
        : { errno: 1105 },
  );
  expect(db.statements).toEqual([SET_LIMIT, "SELECT 1", "UPDATE slow"]);
  if (by === "us") cutLine("us");
  else cutLine("database", "DeadlineExceeded");
  db.behaviour.ignoreStatements = false;
  await pool.end();
});

it.each([
  // PlanetScale names it like a transaction it ended, but the number is the deadlock's.
  [
    "a deadlock",
    { ...planetScaleSays("code = Aborted desc = Deadlock found (errno 1213)"), code: 1213 },
    [],
  ],
  [
    "a statement it refuses",
    planetScaleSays("code = PermissionDenied desc = DDL denied"),
    ['{"pool":"test","code":"PermissionDenied"}'],
  ],
  [
    "a table it doesn't know",
    { code: 1105, message: "table wrong not found" },
    ['{"pool":"test"}'],
  ],
  [
    "a word Vitess doesn't have",
    { code: 1105, message: "wrong value: code = Synthetic" },
    ['{"pool":"test"}'],
  ],
  [
    "a database that is moving",
    planetScaleSays("code = Unavailable desc = not serving"),
    ['{"pool":"test","code":"Unavailable"}'],
  ],
])("another error leaves the connection as it is: %s", async (_, says, told) => {
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("wrong", says);
  const pool = await planetScale(db);
  expect(await failure(pool.query("UPDATE wrong"))).toMatchObject({ errno: says.code });
  await pool.query("SELECT 1");
  expect(db.connects()).toBe(1);
  // One of PlanetScale's own errors leaves a line with a word we know, and never its text.
  expect(warnings.mock.calls).toEqual(
    told.map((detail) => [`[egghead-db] warning=query-error-1105 ${detail}`]),
  );
  await pool.end();
});

it.each(["query", "execute", "in a transaction"] as const)(
  "without a word from the server a statement ends after 18 seconds: %s",
  async (way) => {
    limitQueries();
    const db = await database("greet");
    db.behaviour.ignoreGoodbye = true;
    const pool = await planetScale(db);
    // From the start, so the limit's own clock is held as well.
    holdClocks();
    await pool.query("SELECT 1");
    db.behaviour.ignoreStatements = true;
    const connection = way === "in a transaction" ? await pool.getConnection() : null;
    let ended: unknown = null;
    const work =
      connection?.beginTransaction() ??
      (way === "query" ? pool.query("SELECT 'hangs'") : pool.execute("SELECT 'hangs'"));
    const asked = failure(work).then((error) => (ended = error));
    const next = pool.query("SELECT 'next'");
    await until(() => db.statements.length === 3);
    // Only that one hangs.
    db.behaviour.ignoreStatements = false;
    await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours - 1);
    await pause(50);
    expect(ended).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
    cutLine("us");
    vi.useRealTimers();
    // The pool has one place, and the next in line has it now.
    await next;
    expect(db.connects()).toBe(2);
    expect(await db.stillThere(1)).toBe(0);
    if (connection) {
      expect(await failure(connection.rollback())).toBeInstanceOf(Error);
      connection.release();
    }
    expect(db.statements.slice(3)).toEqual([SET_LIMIT, "SELECT 'next'"]);
    expect(warnings).toHaveBeenCalledTimes(1);
    db.behaviour.ignoreGoodbye = false;
    await pool.end();
  },
);

it.each([
  ["our own, at PlanetScale", true],
  ["the caller's, elsewhere", false],
])("the first statement on a new connection has the limit too: %s", async (_, atPlanetScale) => {
  limitQueries({ database: QUERY_LIMITS.database, ours: 300 });
  const db = await database("greet");
  db.behaviour.ignoreStatements = true;
  const pool = atPlanetScale
    ? await planetScale(db)
    : createPool({ ...options(await db.listen()), connectionLimit: 1 }, "test");
  const asked = failure(pool.query("SELECT 'first'"));
  await until(() => db.statements.length === 1);
  db.behaviour.ignoreStatements = false;
  expect(await Promise.race([asked, pause(3000, "still waiting")])).toMatchObject({
    code: "CONNECTION_CLOSED_HERE",
  });
  cutLine("us");
  expect(warnings).toHaveBeenCalledTimes(1);
  await pool.query("SELECT 'next'");
  expect(db.statements.at(-1)).toBe("SELECT 'next'");
  await pool.end();
});

it.each([QUERY_LIMITS.ours - 1, QUERY_LIMITS.ours * 10])(
  "a statement has its full 18 seconds after the connection was idle for %i ms",
  async (idle) => {
    limitQueries();
    const db = await database("greet");
    const pool = await planetScale(db);
    holdClocks();
    await pool.query("SELECT 1");
    await vi.advanceTimersByTimeAsync(idle);
    await pause(30);
    db.behaviour.ignoreStatements = true;
    let ended: unknown = null;
    const asked = failure(pool.query("SELECT 'hangs'")).then((error) => (ended = error));
    await until(() => db.statements.length === 3);
    await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours - 1);
    await pause(50);
    expect(ended).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // Real time: without a cut this would wait for good.
    await Promise.race([asked, pause(3000)]);
    expect(ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
    cutLine("us");
    await pool.end();
  },
);

it("an instance that was frozen reads what has arrived before it cuts", async () => {
  limitQueries({ database: QUERY_LIMITS.database, ours: 300 });
  const db = await database("greet");
  const pool = await planetScale(db);
  await pool.query("SELECT 1");
  db.behaviour.ignoreStatements = true;
  const asked = pool.query("SELECT 'half'");
  await until(() => db.statements.length === 3);
  // From here Node runs its timers first, and reads the network after that.
  await nextRound();
  // Half of the server's "OK" is here, and then nothing in this process moves.
  db.send(7, 0, 0, 1);
  const until600 = performance.now() + 600;
  while (performance.now() < until600);
  await pause(100);
  db.send(0, 0, 0, 2, 0, 0, 0);
  await asked;
  expect(warnings).not.toHaveBeenCalled();
  db.behaviour.ignoreStatements = false;
  await pool.end();
});

/** A statement hangs, and time passes as we say. Frozen, the clock goes on and no timer runs. */
async function hanging() {
  limitQueries();
  const db = await database("greet");
  holdClocks();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const pool = await planetScale(db);
  const connection = await pool.getConnection();
  await connection.query("SELECT 1");
  db.behaviour.ignoreStatements = true;
  const state: { ended?: unknown } = {};
  void failure(connection.query("SELECT 'hangs'")).then((error) => (state.ended = error));
  await until(() => db.statements.length === 3);
  db.behaviour.ignoreStatements = false;
  const pass = async (ms: number, frozen = 0) => {
    now += ms + frozen;
    await vi.advanceTimersByTimeAsync(ms);
    await pause(50);
  };
  return { db, pool, connection, pass, state };
}
/** The server's "OK". */
const OK = [7, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0] as const;

it.each([1, 2])(
  "after waking up, an answer has two seconds more to come in (frozen %i times)",
  async (times) => {
    const { db, pool, connection, pass, state } = await hanging();
    await pass(1000);
    await pass(QUERY_LIMITS.ours - 1000, 60_000);
    if (times === 2) await pass(2000, 60_000);
    await pass(1999);
    expect(state.ended).toBeUndefined();
    db.send(...OK);
    await until(() => state.ended === null);
    // Nor later: from here the connection counts as any other.
    await pass(QUERY_LIMITS.ours * 2);
    expect(vi.getTimerCount()).toBe(0);
    connection.release();
    await pool.query("SELECT 'next'");
    expect(db.connects()).toBe(1);
    expect(warnings).not.toHaveBeenCalled();
    await pool.end();
  },
);

it("after waking up, a statement without an answer ends two seconds later", async () => {
  const { db, pool, connection, pass, state } = await hanging();
  await pass(QUERY_LIMITS.ours, 60_000);
  await pass(1999);
  expect(state.ended).toBeUndefined();
  await pass(1);
  expect(state.ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
  cutLine("us");
  expect(warnings).toHaveBeenCalledTimes(1);
  connection.release();
  await pool.query("SELECT 'next'");
  expect(db.connects()).toBe(2);
  await pool.end();
});

it("a word of the answer after waking up gives it the full 18 seconds again", async () => {
  const { db, pool, connection, pass, state } = await hanging();
  await pass(QUERY_LIMITS.ours, 60_000);
  db.send(...OK.slice(0, 4));
  await pause(50);
  // The two seconds are over with it: a second timer could outlive the connection.
  expect(vi.getTimerCount()).toBe(1);
  await pass(QUERY_LIMITS.ours - 1);
  expect(state.ended).toBeUndefined();
  db.send(...OK.slice(4));
  await until(() => state.ended === null);
  expect(warnings).not.toHaveBeenCalled();
  connection.release();
  await pool.end();
});

it("a process that is only busy for a second cuts as always", async () => {
  const { pool, connection, pass, state } = await hanging();
  await pass(QUERY_LIMITS.ours, 1000);
  expect(state.ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
  cutLine("us");
  connection.release();
  await pool.end();
});

it("a connection closed while it was waking up leaves nothing behind", async () => {
  const { db, pool, connection, pass, state } = await hanging();
  await pass(QUERY_LIMITS.ours, 60_000);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  // To mysql2 the statement still runs after this, for good.
  connection.destroy();
  // Asking whether it's still there would send it something, and that ends the wait as well.
  await until(() => vi.getTimerCount() === 0);
  expect(await db.stillThere()).toBe(0);
  await pass(4000);
  expect(state.ended).toBeUndefined();
  expect(warnings).not.toHaveBeenCalled();
  await pool.end();
});

it("says nothing about a connection that somebody else has closed", async () => {
  limitQueries();
  const db = await database("greet");
  const pool = await planetScale(db);
  holdClocks();
  const connection = await pool.getConnection();
  await connection.query("SELECT 1");
  db.behaviour.ignoreStatements = true;
  void failure(connection.query("SELECT 'hangs'"));
  await until(() => db.statements.length === 3);
  // To mysql2 the statement still runs after this, for good.
  connection.destroy();
  expect(await db.stillThere()).toBe(0);
  await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours * 2);
  await pause(30);
  expect(vi.getTimerCount()).toBe(0);
  expect(warnings).not.toHaveBeenCalled();
  db.behaviour.ignoreStatements = false;
  await pool.end();
});

it("an answer that takes long but keeps coming isn't cut", async () => {
  limitQueries();
  const db = await database("greet");
  const pool = await planetScale(db);
  holdClocks();
  await pool.query("SELECT 1");
  db.behaviour.ignoreStatements = true;
  const asked = pool.query("SELECT 'big'");
  await until(() => db.statements.length === 3);
  const late = async (...bytes: number[]) => {
    await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours - 1);
    db.send(...bytes);
    await pause(30);
  };
  // The server's "OK", in pieces.
  await late(7);
  await late(0, 0, 1);
  await late(0, 0, 0);
  await late(2, 0, 0, 0);
  await asked;
  // Nor is a connection that has nothing to do.
  await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours * 10);
  await pause(30);
  expect(vi.getTimerCount()).toBe(0);
  db.behaviour.ignoreStatements = false;
  await pool.query("SELECT 2");
  expect(db.connects()).toBe(1);
  expect(warnings).not.toHaveBeenCalled();
  await pool.end();
});

/** One statement on a connection without a pool. */
const askOnce = async (at: mysql.ConnectionOptions, words: string, connect = connectMysql) => {
  const connection = await connect(at);
  await connection.query(words);
  await connection.end();
};

it("a connection without a pool has the limits too, once the website turns them on", async () => {
  const db = await database("greet");
  const at = await optionsAtPlanetScale(db);
  // A script, an import or the erasure.
  await askOnce(at, "SELECT 'script'");
  limitQueries();
  await askOnce(at, "SELECT 'site'");
  // A build has no limit, even if it runs the website's start.
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  await askOnce(at, "SELECT 'build'");
  vi.unstubAllEnvs();
  expect(db.statements).toEqual(["SELECT 'script'", SET_LIMIT, "SELECT 'site'", "SELECT 'build'"]);
  const plain = await database("greet");
  await askOnce(options(await plain.listen()), "SELECT 'plain'");
  expect(plain.statements).toEqual(["SELECT 'plain'"]);
  expect(warnings).not.toHaveBeenCalled();
});

it("a statement the database ended is the last on a connection without a pool", async () => {
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("slow", RAN_OUT);
  const connection = await connectMysql(await optionsAtPlanetScale(db));
  await connection.beginTransaction();
  // Both at once, as a page does that reads several things.
  const slow = failure(connection.query("UPDATE slow"));
  const behind = failure(connection.query("UPDATE behind"));
  expect(await slow).toMatchObject({ errno: 1105 });
  expect(await behind).toBeInstanceOf(Error);
  expect(await failure(connection.query("COMMIT"))).toBeInstanceOf(Error);
  expect(await db.stillThere()).toBe(0);
  // What every caller does in the end. An error from here would hide the real one.
  expect(await failure(connection.end())).toBeNull();
  expect(db.statements).toEqual([SET_LIMIT, "START TRANSACTION", "UPDATE slow"]);
  cutLine("database", "DeadlineExceeded", "single");
  expect(warnings).toHaveBeenCalledTimes(1);
});

it("a caller's statement ends after 18 seconds if nothing comes after the login", async () => {
  limitQueries();
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  db.behaviour.ignoreStatements = true;
  const at = await optionsAtPlanetScale(db);
  holdClocks();
  const connection = await connectMysql(at);
  let ended: unknown = null;
  const asked = failure(connection.query("SELECT 'behind'")).then((error) => (ended = error));
  await until(() => db.statements.length === 1);
  await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours - 1);
  await pause(50);
  expect(ended).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await Promise.race([asked, pause(3000)]);
  expect(ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
  // It waited behind our own, and was never sent.
  expect(db.statements).toEqual([SET_LIMIT]);
  expect(await failure(connection.end())).toBeNull();
  cutLine("us", undefined, "single");
  expect(warnings).toHaveBeenCalledTimes(1);
  db.behaviour.ignoreGoodbye = false;
});

it.each([
  ["no room", NO_ROOM],
  ["its time ran out", RAN_OUT],
  ["a transaction ended", TRANSACTION_ENDED],
  ["given up", planetScaleSays("code = Canceled desc = context canceled")],
  ["Vitess' own number", { code: 1317, message: "synthetic" }],
])("no answer to our own statement takes the connection away: %s", async (_, says) => {
  vi.resetModules();
  const { connectMysql: connect } = await import("../../src/db/connect");
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("SET query_timeout", says);
  const at = await optionsAtPlanetScale(db);
  await askOnce(at, "SELECT 'single'", connect);
  const pool = createPool({ ...at, connectionLimit: 1 }, "test");
  await pool.query("SELECT 'pool'");
  await pool.end();
  expect(db.connects()).toBe(2);
  expect(db.statements).toEqual([SET_LIMIT, "SELECT 'single'", SET_LIMIT, "SELECT 'pool'"]);
  expect(warnings.mock.calls).toEqual(
    ["single", "test"].map((name) => [
      `[egghead-db] warning=query-limit-refused {"pool":"${name}","errno":${says.code}}`,
    ]),
  );
});

it("one warning doesn't keep another from being said", async () => {
  vi.resetModules();
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  const { connectMysql: connect } = await import("../../src/db/connect");
  limitQueries();
  const plain = await database("greet");
  await askOnce(options(await plain.listen()), "SELECT 1", connect);
  const db = await database("greet");
  db.behaviour.errors.set("SET query_timeout", 1193);
  await askOnce(await optionsAtPlanetScale(db), "SELECT 2", connect);
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=query-limit-unknown-host {"pool":"single"}'],
    ['[egghead-db] warning=query-limit-refused {"pool":"single","errno":1193}'],
  ]);
});

it("without a word from the server a connection without a pool ends after 18 seconds", async () => {
  limitQueries();
  const db = await database("greet");
  const at = await optionsAtPlanetScale(db);
  holdClocks();
  const connection = await connectMysql(at);
  await connection.query("SELECT 1");
  db.behaviour.ignoreGoodbye = true;
  db.behaviour.ignoreStatements = true;
  let ended: unknown = null;
  const asked = failure(connection.query("SELECT 'hangs'")).then((error) => (ended = error));
  await until(() => db.statements.length === 3);
  await vi.advanceTimersByTimeAsync(QUERY_LIMITS.ours - 1);
  await pause(50);
  expect(ended).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await Promise.race([asked, pause(3000)]);
  expect(ended).toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
  expect(await db.stillThere()).toBe(0);
  cutLine("us", undefined, "single");
  expect(warnings).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  db.behaviour.ignoreGoodbye = false;
});

it.each([
  ["destroy", async (connection: mysql.Connection) => connection.destroy()],
  ["end", async (connection: mysql.Connection) => connection.end()],
])("the limits leave no clock behind when a connection is closed: %s", async (_, goodbye) => {
  limitQueries();
  const db = await database("greet");
  const at = await optionsAtPlanetScale(db);
  holdClocks();
  const connection = await connectMysql(at);
  await connection.query("SELECT 1");
  await goodbye(connection);
  expect(await db.stillThere()).toBe(0);
  await until(() => vi.getTimerCount() === 0);
  expect(vi.getTimerCount()).toBe(0);
  expect(warnings).not.toHaveBeenCalled();
});

it("says once, and not with each connection, that the limit was refused", async () => {
  vi.resetModules();
  const { connectMysql: connect } = await import("../../src/db/connect");
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("SET query_timeout", 1193);
  const at = await optionsAtPlanetScale(db);
  await askOnce(at, "SELECT 1", connect);
  await askOnce(at, "SELECT 2", connect);
  expect(db.statements).toEqual([SET_LIMIT, "SELECT 1", SET_LIMIT, "SELECT 2"]);
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=query-limit-refused {"pool":"single","errno":1193}'],
  ]);
});

it("names one of PlanetScale's own errors once a minute, for each pool and word", async () => {
  limitQueries();
  const db = await database("greet");
  db.behaviour.errors.set("moving", planetScaleSays("code = Unavailable desc = not serving"));
  db.behaviour.errors.set("denied", planetScaleSays("code = PermissionDenied desc = DDL denied"));
  db.behaviour.errors.set("wordless", { code: 1105, message: "table wrong not found" });
  const at = await optionsAtPlanetScale(db);
  const one = createPool({ ...at, connectionLimit: 1 }, "one");
  const two = createPool({ ...at, connectionLimit: 1 }, "two");
  // A whole number, so a minute later is a minute later.
  let now = Math.ceil(performance.now());
  vi.spyOn(performance, "now").mockImplementation(() => now);
  // Each pool has one place, so they run one after the other.
  const ask = async (pool: mysql.Pool, ...words: string[]) => {
    const errors = await Promise.all(words.map(async (word) => failure(pool.query(word))));
    expect(errors.every((error) => error instanceof Error)).toBe(true);
  };
  const lines = () =>
    warnings.mock.calls
      .splice(0)
      .map((call: unknown[]) => String(call[0]).replace(/^.* warning=/, ""));
  await ask(one, "moving", "moving", "denied", "wordless", "moving", "wordless", "denied");
  await ask(two, "moving", "moving");
  expect(lines()).toEqual([
    'query-error-1105 {"pool":"one","code":"Unavailable"}',
    'query-error-1105 {"pool":"one","code":"PermissionDenied"}',
    'query-error-1105 {"pool":"one"}',
    'query-error-1105 {"pool":"two","code":"Unavailable"}',
  ]);
  now += SAY_AGAIN_MS - 1;
  await ask(one, "moving");
  expect(lines()).toEqual([]);
  now += 1;
  await ask(one, "moving", "moving");
  expect(lines()).toEqual(['query-error-1105 {"pool":"one","code":"Unavailable"}']);
  await one.end();
  await two.end();
});

const runFile = promisify(execFile);
const child = fileURLToPath(new URL("database-close.child.ts", import.meta.url));
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
it.each([
  ["login goes quiet", "quiet login", "DATABASE_LOGIN_TOO_LONG", 1],
  ["login goes quiet", "tls, quiet login", "DATABASE_LOGIN_TOO_LONG", 1],
  [
    "logins go quiet in a pool of one",
    "quiet login",
    "HANDSHAKE_SSL_ERROR, HANDSHAKE_SSL_ERROR, 0 open",
    2,
  ],
  ["logins go quiet in a pool of one", "tls, quiet login", "ECONNRESET, ECONNRESET, 0 open", 2],
  ["refused, and not closed", "refuse", "ER_CON_COUNT_ERROR", 0],
  ["refused, and not closed, in a pool of one", "refuse", "ER_CON_COUNT_ERROR, 1 open, then 0", 0],
  ["refused, and not closed", "tls, refuse", "ER_ACCESS_DENIED_ERROR", 0],
  [
    "refused, and not closed, in a pool of one",
    "tls, refuse",
    "ER_ACCESS_DENIED_ERROR, 1 open, then 0",
    0,
  ],
  ["open for longer than a login may take, in a pool of one", "tls", "1 open", 0],
  ["nothing to do", "tls", "closed", 0],
  ["closed twice", "tls", "closed", 0],
  ["a statement hangs", "tls", "CONNECTION_CLOSED_HERE", 0],
  ["a statement hangs, and we say goodbye", "tls", "CONNECTION_CLOSED_HERE, done, closed 1", 0],
  [
    "a statement hangs too long in a pool of one",
    "tls",
    "CONNECTION_CLOSED_HERE, rollback other, next done, 1 open",
    0,
  ],
  // The next one's connection is the one that is open.
  ["a statement hangs in a pool of one", "tls", "CONNECTION_CLOSED_HERE, next done, 1 open", 0],
] as const)(
  "over TLS the process lives on, and nothing stays open: %s (%s)",
  async (what, answer, result, unanswered) => {
    const db = await database(answer);
    db.behaviour.ignoreGoodbye = true;
    db.behaviour.ignoreStatements = true;
    const port = await db.listen();
    // Rejects if the process ends with an error.
    const { stdout } = await runFile(
      process.execPath,
      ["--import", "tsx", child, what, String(port)],
      { cwd: repo },
    );
    expect(JSON.parse(stdout)).toBe(result);
    expect(db.unanswered()).toBe(unanswered);
  },
  20_000,
);

it("a pool's connection outlives the login's limit without TLS, too", async () => {
  const db = await database("greet");
  const pool = createPool(options(await db.listen()), "test");
  holdClocks();
  await pool.query("SELECT 1");
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(POOL_LOGIN_MS);
  await pool.query("SELECT 1");
  expect(db.connects()).toBe(1);
  expect(warnings).not.toHaveBeenCalled();
  await pool.end();
});

/** `mysql.createPool(…)` under any name, or taken from the driver by its own name. */
const DRIVERS_POOL =
  /\.createPool\(|import (?!type )[^;]*\bcreatePool\b[^;]*from "mysql2(?:\/promise)?"/;

it.each([
  ["quiet login", "ECONNRESET", false],
  ["refuse", "ER_CON_COUNT_ERROR", true],
] as const)("a pool says once that it closed a login: %s", async (answer, code, atOnce) => {
  const db = await database(answer);
  const pool = createPool(options(await db.listen()), "test");
  holdClocks();
  let heard: unknown = null;
  const asked = pool.query("SELECT 1").catch((error: unknown) => (heard = error));
  await until(() => db.unanswered() === 1 || heard !== null);
  expect(heard !== null).toBe(atOnce);
  await vi.advanceTimersByTimeAsync(POOL_LOGIN_MS - 1);
  expect(warnings).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await asked;
  expect(heard).toMatchObject({ code });
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=pool-login-closed {"limitMs":10000,"build":false}'],
  ]);
  expect(await db.stillThere()).toBe(0);
});

it("every pool of this site has the login's limit", async () => {
  const source = fileURLToPath(new URL("../../src/", import.meta.url));
  const pools: string[] = [];
  const files = (await readdir(source, { recursive: true })).filter(
    (file) => /\.tsx?$/.test(file) && !/\.(test|integration|planetscale-smoke)\./.test(file),
  );
  await Promise.all(
    files.map(async (file) => {
      if (DRIVERS_POOL.test(await readFile(source + file, "utf8"))) pools.push(file);
    }),
  );
  expect(pools).toEqual(["db/create-pool.ts"]);
});

it("a build's page gets a second try, too", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("hang up", "greet");
  point(await db.listen());
  const connection = await createEggheadMysqlConnection();
  connection.destroy();
  expect(db.connects()).toBe(2);
  expect(warnings.mock.calls).toEqual([line("PROTOCOL_CONNECTION_LOST", 2, true)]);
});

it("never tries again once a statement was sent", async () => {
  vi.stubEnv("EGGHEAD_DB_READ_ONLY", "session");
  const db = await database("greet");
  db.behaviour.dropStatements = true;
  point(await db.listen());
  // The same code as a lost connect, but after the SET.
  await expect(createEggheadMysqlConnection()).rejects.toMatchObject({
    code: "PROTOCOL_CONNECTION_LOST",
  });
  expect(db.connects()).toBe(1);
  expect(db.statements).toEqual(["SET SESSION TRANSACTION READ ONLY"]);
  expect(warnings).not.toHaveBeenCalled();
});

it("makes the session read-only on the connection that worked, and once", async () => {
  vi.stubEnv("EGGHEAD_DB_READ_ONLY", "session");
  const db = await database("hang up", "greet");
  point(await db.listen());
  const connection = await createEggheadMysqlConnection();
  expect(db.statements).toEqual(["SET SESSION TRANSACTION READ ONLY"]);
  await expect(async () => connection.query("DELETE FROM synthetic")).rejects.toThrow(
    "Refusing a non-read statement",
  );
  connection.destroy();
  expect(db.connects()).toBe(2);
  expect(db.statements).toHaveLength(1);
});

/** The longest a caller can wait: every limit, and every pause at its longest. */
const longest = ({ tries }: typeof LIVE_PLAN) =>
  tries.reduce((total, { limitMs, pauseMs }) => total + limitMs + 2 * pauseMs, 0);

it("a visitor waits less than mysql2's own 10 seconds, a build less than Next allows", async () => {
  expect(longest(LIVE_PLAN)).toBe(9800);
  expect(LIVE_PLAN.budgetMs).toBe(10_000);
  // The slowest greeting that still gets through.
  expect(LIVE_PLAN.tries.at(-1)?.limitMs).toBe(5000);
  expect(longest(BUILD_PLAN)).toBe(38_000);
  expect(BUILD_PLAN.budgetMs).toBe(38_000);
  expect(BUILD_WAIT_MS).toBe(10_000);
  const connect = vi
    .spyOn(mysql, "createConnection")
    .mockRejectedValue(Object.assign(new Error("synthetic"), { code: "ER_SYNTHETIC" }));
  const limit = async () => {
    await expect(connectMysql(options(1))).rejects.toThrow("synthetic");
    return connect.mock.lastCall?.[0];
  };
  expect(await limit()).toMatchObject({ connectTimeout: 2000 });
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  expect(await limit()).toMatchObject({ connectTimeout: 10_000 });
});

it("waits before each new try, longer than asked by a part that differs", async () => {
  const db = await database("hang up", "hang up", "greet");
  const port = await db.listen();
  // Half of the pause on top, here for both.
  vi.spyOn(performance, "now").mockReturnValue(1.0005);
  const tries = [40, 80, 0].map((pauseMs) => ({ limitMs: 1000, pauseMs }));
  const slow = { tries, budgetMs: 5000 };
  const start = Date.now();
  const connection = await connectWithRetries(options(port), slow);
  connection.destroy();
  // 60 and 120, less a millisecond or two for each timer.
  expect(Date.now() - start).toBeGreaterThanOrEqual(175);
});

it("pauses without Math.random, which would stop a prerender, and says it was a build", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("hang up", "greet");
  const port = await db.listen();
  const random = vi.spyOn(Math, "random");
  const connection = await connectWithRetries(options(port), quick);
  connection.destroy();
  expect(random).not.toHaveBeenCalled();
  expect(warnings.mock.calls).toEqual([line("PROTOCOL_CONNECTION_LOST", 2, true)]);
});

it("a build opens a few connections at a time, and each one that closes lets the next in", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  point(await db.listen());
  const held: mysql.Connection[] = [];
  const reads = Array.from({ length: BUILD_OPEN + 3 }, async () => {
    held.push(await createEggheadMysqlConnection());
  });
  await only(db, BUILD_OPEN);
  // However it closes: said goodbye, dropped here, or dropped by the server.
  await held[0]?.end();
  await only(db, BUILD_OPEN + 1);
  held[1]?.destroy();
  await only(db, BUILD_OPEN + 2);
  held[2]?.on("error", () => {});
  db.dropOldest();
  await only(db, BUILD_OPEN + 3);
  await Promise.all(reads);
  for (const connection of held) connection.destroy();
});

it.each([
  ["destroy", async (connection: mysql.Connection) => connection.destroy()],
  ["end", async (connection: mysql.Connection) => connection.end()],
])(
  "our goodbye gives the turn back once the socket is gone, whatever the server does: %s",
  async (_, goodbye) => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const db = await database("greet");
    db.behaviour.ignoreGoodbye = true;
    const port = await db.listen();
    const held = await Promise.all(
      Array.from({ length: BUILD_OPEN }, async () => connectMysql(options(port))),
    );
    const next = connectMysql(options(port));
    await only(db, BUILD_OPEN);
    const start = performance.now();
    await Promise.all(held.map(goodbye));
    await only(db, BUILD_OPEN);
    const last = await next;
    expect(performance.now() - start).toBeGreaterThanOrEqual(GOODBYE_MS - 5);
    expect(performance.now() - start).toBeLessThan(GOODBYE_MS + 3000);
    expect(db.connects()).toBe(BUILD_OPEN + 1);
    expect(await db.stillThere(BUILD_OPEN)).toBe(0);
    db.behaviour.ignoreGoodbye = false;
    last.destroy();
  },
);

it("a turn from a connection we close for good counts once", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  const port = await db.listen();
  const connect = async () => connectMysql(options(port));
  const held = await Promise.all(Array.from({ length: BUILD_OPEN }, connect));
  const waiting = Array.from({ length: 3 }, connect);
  held[0]?.destroy();
  await only(db, BUILD_OPEN + 1);
  db.behaviour.ignoreGoodbye = false;
  for (const connection of held.slice(1)) connection.destroy();
  for (const connection of await Promise.all(waiting)) connection.destroy();
});

it("closes a connection for good that can't even send its goodbye", async () => {
  const db = await database("greet");
  const connection = await connectMysql(options(await db.listen()));
  db.goDeaf();
  // More than the network takes on its way.
  const asked = expect(
    connection.query(`SELECT '${"x".repeat(30_000_000)}'`),
  ).rejects.toMatchObject({ code: "CONNECTION_CLOSED_HERE" });
  await pause(50);
  expect(socketOf(Object(Reflect.get(connection, "connection")))?.writableLength).toBeGreaterThan(
    0,
  );
  connection.destroy();
  await asked;
});

it("takes the address from a whole URL, too", async () => {
  const db = await database("greet");
  const uri = `mysql://synthetic-user:${PASSWORD}@127.0.0.1:${await db.listen()}/connect_test`;
  const connection = await connectMysql({ uri });
  connection.destroy();
  expect(db.connects()).toBe(1);
});

it("a visitor's connection is closed for good as well", async () => {
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  const connection = await connectMysql(options(await db.listen()));
  await connection.end();
  await pause(GOODBYE_MS + 100);
  expect(await db.stillThere()).toBe(0);
});

it("a connection over TLS keeps its turn until it is closed", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("tls");
  const secure = options(await db.listen(), { ssl: ANONYMOUS });
  const held = await Promise.all(
    Array.from({ length: BUILD_OPEN }, async () => connectMysql(secure)),
  );
  const next = connectMysql(secure);
  await only(db, BUILD_OPEN);
  await held[0]?.end();
  (await next).destroy();
  expect(db.connects()).toBe(BUILD_OPEN + 1);
  for (const connection of held.slice(1)) connection.destroy();
});

it("a build's failed connect gives its turn back", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  const port = await db.listen();
  const refused = Array.from({ length: BUILD_OPEN * 2 }, async () =>
    expect(connectMysql(options(port, { password: "" }))).rejects.toMatchObject({
      code: "ER_ACCESS_DENIED_ERROR",
    }),
  );
  await Promise.all(refused);
  expect(db.connects()).toBe(BUILD_OPEN * 2);
});

it("a visitor never waits for another", async () => {
  const db = await database("greet");
  point(await db.listen());
  const connections = await Promise.all(
    Array.from({ length: BUILD_OPEN * 4 }, async () => createEggheadMysqlConnection()),
  );
  expect(db.connects()).toBe(BUILD_OPEN * 4);
  for (const connection of connections) connection.destroy();
});

it("reads that each hold one connection and need a second don't block each other for good", async () => {
  const ahead = vi.fn<() => void>();
  const take = turns(2, 300, ahead);
  const start = Date.now();
  const read = async () => {
    const giveFirst = await take();
    const giveSecond = await take();
    giveSecond();
    giveFirst();
  };
  await Promise.all([read(), read(), read()]);
  expect(Date.now() - start).toBeGreaterThanOrEqual(295);
  expect(ahead).toHaveBeenCalled();
  ahead.mockClear();
  // Nothing is left behind: two turns are free again, and the third waits.
  const gives = [await take(), await take()];
  const third = take().then(() => "in");
  expect(await Promise.race([third, new Promise((done) => setTimeout(done, 20, "waits"))])).toBe(
    "waits",
  );
  gives[0]?.();
  expect(await third).toBe("in");
  expect(ahead).not.toHaveBeenCalled();
});

it("one that went ahead still counts, so the next waits for both", async () => {
  const take = turns(1, 500, () => {});
  const giveFirst = await take();
  // Goes ahead beside the first.
  const giveSecond = await take();
  const next = take().then(() => "in");
  const waits = async () =>
    Promise.race([next, new Promise((done) => setTimeout(done, 20, "waits"))]);
  giveFirst();
  expect(await waits()).toBe("waits");
  giveSecond();
  expect(await waits()).toBe("in");
});

it("a build's read that waited too long says so in the log", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  const port = await db.listen();
  vi.resetModules();
  const turnsFile = "../../src/db/build-turns";
  vi.doMock(turnsFile, async (original) => ({ ...(await original<object>()), BUILD_WAIT_MS: 50 }));
  const { connectMysql: connect } = await import("../../src/db/connect");
  vi.doUnmock(turnsFile);
  const held = await Promise.all(
    Array.from({ length: BUILD_OPEN + 1 }, async () => connect(options(port))),
  );
  for (const connection of held) connection.destroy();
  expect(warnings.mock.calls).toEqual([
    ['[egghead-db] warning=build-turn-skipped {"waitedMs":50}'],
  ]);
});

it("a turn given back twice counts once", async () => {
  const take = turns(1, 10_000, () => {});
  const give = await take();
  give();
  give();
  await take();
  const next = take().then(() => "in");
  expect(await Promise.race([next, new Promise((done) => setTimeout(done, 20, "waits"))])).toBe(
    "waits",
  );
});
