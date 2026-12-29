import mysql from "mysql2/promise";
import type { Socket } from "node:net";

import { endLogin, loginSocket, type Asked } from "./connect";
import { socketOf } from "./close-connection";
import { queryLimiter } from "./query-limit";

/** From the first packet to the end of the login. mysql2's own `connectTimeout` ends with the
 * server's first word, and after that a login that goes quiet keeps its place for good. */
export const POOL_LOGIN_MS = 10_000;

/** Over TLS a connection has a socket of its own around ours. Both have the same two ends. */
const ends = ({ localPort, remoteAddress }: Socket) => `${localPort} ${remoteAddress}`;

/** A pool whose logins end. One that takes too long fails, and its place in the pool is free
 * for the next. One that the server refused has failed already, but if the server left it open
 * it is closed here as well, so the warning says no more than that. A connection that is open
 * and logged in isn't touched by that. What limits its statements is in `query-limit.ts`, and
 * `name` is what the log calls this pool. */
export function createPool(
  options: mysql.PoolOptions,
  name: string,
  loginMs = POOL_LOGIN_MS,
): mysql.Pool {
  const limits = new Map<string, NodeJS.Timeout>();
  // mysql2 asks once for each connection.
  const stream = (asked: Asked) => {
    const socket = loginSocket(asked);
    const limit = setTimeout(() => endLogin("pool-login-closed", socket, loginMs), loginMs);
    socket.once("close", () => clearTimeout(limit));
    socket.once("connect", () => {
      const key = ends(socket);
      limits.set(key, limit);
      // Another connection may have the same two ends by then.
      socket.once("close", () => {
        if (limits.get(key) === limit) limits.delete(key);
      });
    });
    return socket;
  };
  const pool = mysql.createPool({ ...options, stream });
  const limit = queryLimiter(name, options.host?.endsWith(".connect.psdb.cloud") ?? false);
  // The connection has logged in. The one inside the promise pool says so.
  pool.pool.on("connection", (connection) => {
    limit(connection);
    const socket = socketOf(connection);
    if (!socket) return;
    clearTimeout(limits.get(ends(socket)));
    limits.delete(ends(socket));
  });
  return pool;
}
