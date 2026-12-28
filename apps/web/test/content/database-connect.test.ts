import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import mysql2 from "mysql2";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BUILD_OPEN, BUILD_WAIT_MS, turns } from "../../src/db/build-turns";
import { BUILD_PLAN, LIVE_PLAN, connectMysql, connectWithRetries } from "../../src/db/connect";
import { createEggheadMysqlConnection } from "../../src/db/local-docker";

// A lost connect gets two more tries. The server here is a real one on a real port, so
// mysql2 and the network decide what each failure looks like.

type Answer = "greet" | "silent" | "hang up" | "stall" | "bad tls" | "tls";
const PASSWORD = "synthetic";
const quick = { tries: [1, 2, 3].map(() => ({ limitMs: 60, pauseMs: 1 })), budgetMs: 5000 };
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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

/** Takes the login over TLS, whoever it is, and closes at the next word. */
function greetOverTls(socket: Socket) {
  socket.write(tlsGreeting());
  socket.once("data", (asked: Buffer) => {
    socket.pause();
    // The wish for TLS is one packet of 36 bytes. The rest is TLS already.
    if (asked.length > 36) socket.unshift(asked.subarray(36));
    const secure = new TLSSocket(socket, { isServer: true, ...ANONYMOUS });
    secure.on("error", () => {});
    secure.once("data", () => {
      secure.write(Buffer.from([7, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0]));
      secure.once("data", () => secure.end());
    });
  });
}

/** Answers each connect as told, and the last way from then on. */
async function database(...answers: Answer[]) {
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  /** What the server does with a statement. */
  const behaviour = { dropStatements: false, ignoreGoodbye: false };
  let connects = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("end", () => {
      if (!behaviour.ignoreGoodbye) socket.end();
    });
    const answer = answers[Math.min(connects, answers.length - 1)];
    connects += 1;
    if (answer === "silent") return;
    if (answer === "hang up") {
      socket.end();
      return;
    }
    if (answer === "tls") {
      greetOverTls(socket);
      return;
    }
    if (answer === "stall") {
      socket.write(tlsGreeting());
      setTimeout(() => socket.end(), 150);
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
    const run = (sql: string) => {
      statements.push(sql);
      if (behaviour.dropStatements) socket.destroy();
      else connection.writeOk();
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
  return { listen, statements, behaviour, connects: () => connects, dropOldest, server };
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
  const connection = await connectWithRetries(options(await db.listen()), quick);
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
  await expect(connectWithRetries(options(await db.listen()), quick)).rejects.toMatchObject({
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

it("starts no new try once the time is used up, however the server spent it", async () => {
  // It greets, so mysql2 waits without a limit. Then it says nothing, and hangs up.
  const db = await database("stall");
  const port = await db.listen();
  const lost = { code: "PROTOCOL_CONNECTION_LOST" };
  await expect(
    connectWithRetries(options(port), { ...quick, budgetMs: 100 }),
  ).rejects.toMatchObject(lost);
  expect(db.connects()).toBe(1);
  expect(warnings).not.toHaveBeenCalled();
  // All tries count together: 150 ms leave time for a second one, 300 for no third.
  await expect(
    connectWithRetries(options(port), { ...quick, budgetMs: 200 }),
  ).rejects.toMatchObject(lost);
  expect(db.connects()).toBe(3);
  await expect(connectWithRetries(options(port), quick)).rejects.toMatchObject(lost);
  expect(db.connects()).toBe(6);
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
  const plan = { tries, budgetMs: 5000 };
  const start = Date.now();
  const connection = await connectWithRetries(options(port), plan);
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

/** Long enough for a connect that isn't held back to arrive. */
const settle = () => new Promise((done) => setTimeout(done, 100));

it("a build opens a few connections at a time, and each one that closes lets the next in", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  point(await db.listen());
  const held: mysql.Connection[] = [];
  const reads = Array.from({ length: BUILD_OPEN + 3 }, async () => {
    held.push(await createEggheadMysqlConnection());
  });
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN);
  // However it closes: said goodbye, dropped here, or dropped by the server.
  await held[0]?.end();
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN + 1);
  held[1]?.destroy();
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN + 2);
  held[2]?.on("error", () => {});
  db.dropOldest();
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN + 3);
  await Promise.all(reads);
  for (const connection of held) connection.destroy();
  await settle();
});

it("a connection dropped here gives its turn back, even if the server never answers", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("greet");
  db.behaviour.ignoreGoodbye = true;
  const port = await db.listen();
  const held = await Promise.all(
    Array.from({ length: BUILD_OPEN }, async () => connectMysql(options(port))),
  );
  const next = connectMysql(options(port));
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN);
  for (const connection of held) connection.destroy();
  (await next).destroy();
  expect(db.connects()).toBe(BUILD_OPEN + 1);
});

it("a connection over TLS keeps its turn until it is closed", async () => {
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  const db = await database("tls");
  const secure = options(await db.listen(), { ssl: ANONYMOUS });
  const held = await Promise.all(
    Array.from({ length: BUILD_OPEN }, async () => connectMysql(secure)),
  );
  const next = connectMysql(secure);
  await settle();
  expect(db.connects()).toBe(BUILD_OPEN);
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
  const take = turns(2, 50, ahead);
  const start = Date.now();
  const read = async () => {
    const giveFirst = await take();
    const giveSecond = await take();
    giveSecond();
    giveFirst();
  };
  await Promise.all([read(), read(), read()]);
  expect(Date.now() - start).toBeGreaterThanOrEqual(45);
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
  const take = turns(1, 80, () => {});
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
