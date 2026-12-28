import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import mysql2 from "mysql2";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BUILD_OPEN, BUILD_WAIT_MS, turns } from "../../src/db/build-turns";
import { BUILD_TRIES, LIVE_TRIES, connectMysql, connectWithRetries } from "../../src/db/connect";
import { createEggheadMysqlConnection } from "../../src/db/local-docker";

// A lost connect gets two more tries. The server here is a real one on a real port, so
// mysql2 and the network decide what each failure looks like.

type Answer = "greet" | "silent" | "hang up" | "bad tls";
const PASSWORD = "synthetic";
const quick = [1, 2, 3].map(() => ({ limitMs: 60, pauseMs: 1 }));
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

/** Answers each connect as told, and the last way from then on. */
async function database(...answers: Answer[]) {
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  /** What the server does with a statement. */
  const behaviour = { dropStatements: false };
  let connects = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const answer = answers[Math.min(connects, answers.length - 1)];
    connects += 1;
    if (answer === "silent") return;
    if (answer === "hang up") {
      socket.end();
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
const longest = (tries: typeof LIVE_TRIES) =>
  tries.reduce((total, { limitMs, pauseMs }) => total + limitMs + 2 * pauseMs, 0);

it("a visitor waits less than mysql2's own 10 seconds, a build less than Next allows", async () => {
  expect(longest(LIVE_TRIES)).toBe(9800);
  expect(longest(BUILD_TRIES) + BUILD_WAIT_MS).toBe(48_000);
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
  const start = Date.now();
  const connection = await connectWithRetries(options(port), tries);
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
