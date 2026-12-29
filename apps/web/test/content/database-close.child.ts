// Runs in a process of its own, started by `database-connect.test.ts`: over TLS, a wrong close
// ends the whole process. Usage: database-close.child.ts <case> <port>
import { setTimeout as pause } from "node:timers/promises";
import { closeNow, endForSure } from "../../src/db/close-connection";
import { connectWithRetries } from "../../src/db/connect";
import { createPool } from "../../src/db/create-pool";
import { limitQueries } from "../../src/db/query-limit";

const [, , name = "", port] = process.argv;
const options = {
  host: "127.0.0.1",
  port: Number(port),
  user: "synthetic-user",
  password: "synthetic",
  database: "connect_test",
  // TLS without a certificate, as in the test's server.
  ssl: {
    ciphers: "AECDH-AES256-SHA:@SECLEVEL=0",
    maxVersion: "TLSv1.2",
    rejectUnauthorized: false,
  },
};
const open = async (budgetMs = 5000) =>
  connectWithRetries(options, { tries: [{ limitMs: budgetMs, pauseMs: 0 }], budgetMs });
const pool = (loginMs?: number) => createPool({ ...options, connectionLimit: 1 }, "child", loginMs);

/** How it ended, or that it didn't. */
const ending = async (work: Promise<unknown>) =>
  Promise.race([
    work.then(
      () => "done",
      (error: unknown) => (error instanceof Error && "code" in error ? error.code : "other"),
    ),
    pause(9000, "never"),
  ]);

/** This process's own count, so nothing the server does can change it. */
const openSockets = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === "TCPSocketWrap").length;

const cases: Record<string, () => Promise<unknown>> = {
  "login goes quiet": async () => ending(open(3000)),
  "refused, and not closed": async () => ending(open()),
  "logins go quiet in a pool of one": async () => {
    const one = pool(3000);
    // The second gets the place of the first.
    const both = [ending(one.getConnection()), ending(one.getConnection())];
    const ended = (await Promise.all(both)).join(", ");
    await pause(100);
    return `${ended}, ${openSockets()} open`;
  },
  "refused, and not closed, in a pool of one": async () => {
    const refused = await ending(pool(2000).getConnection());
    const before = openSockets();
    await pause(2500);
    return `${String(refused)}, ${before} open, then ${openSockets()}`;
  },
  "open for longer than a login may take, in a pool of one": async () => {
    await pool(2000).getConnection();
    await pause(2500);
    return `${openSockets()} open`;
  },
  "nothing to do": async () => {
    closeNow(await open());
    return "closed";
  },
  "closed twice": async () => {
    const connection = await open();
    closeNow(connection);
    closeNow(connection);
    return "closed";
  },
  "a statement hangs": async () => {
    const connection = await open();
    const asked = ending(connection.query("SELECT 1"));
    await pause(50);
    closeNow(connection);
    return asked;
  },
  "a statement hangs, and we say goodbye": async () => {
    const connection = await open();
    let closed = 0;
    endForSure(connection, () => (closed += 1));
    const asked = ending(connection.query("SELECT 1"));
    const ended = await ending(connection.end());
    await pause(50);
    return `${String(await asked)}, ${String(ended)}, closed ${closed}`;
  },
  "a statement hangs too long in a pool of one": async () => {
    limitQueries({ database: 200, ours: 300 });
    const one = pool();
    const connection = await one.getConnection();
    const asked = ending(connection.execute("SELECT ?", [1]));
    const next = ending(one.getConnection());
    const cut = String(await asked);
    const rollback = String(await ending(connection.rollback()));
    connection.release();
    return `${cut}, rollback ${rollback}, next ${String(await next)}, ${openSockets()} open`;
  },
  "a statement hangs in a pool of one": async () => {
    const one = pool();
    const connection = await one.getConnection();
    const asked = ending(connection.execute("SELECT ?", [1]));
    const next = ending(one.getConnection());
    await pause(50);
    closeNow(connection);
    connection.release();
    return `${String(await asked)}, next ${String(await next)}, ${openSockets()} open`;
  },
};

const result = await cases[name]?.();
// A second error would come now.
await pause(100);
const left = name.includes("pool") ? 0 : openSockets();
console.log(JSON.stringify(left ? `${String(result)}, ${left} left open` : result));
process.exit(0);
