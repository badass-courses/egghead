import mysql from "mysql2/promise";
import type { Socket } from "node:net";

import { endLogin, loginSocket, type Asked } from "./connect";
import { socketOf } from "./close-connection";

/** From the first packet to the end of the login. mysql2's own `connectTimeout` ends with the
 * server's first word, and after that a login that goes quiet keeps its place for good. */
export const POOL_LOGIN_MS = 10_000;

/** Over TLS a connection has a socket of its own around ours. Both have the same two ends. */
const ends = ({ localPort, remoteAddress }: Socket) => `${localPort} ${remoteAddress}`;

/** A pool whose logins end. One that takes too long fails, and its place in the pool is free
 * for the next. So does one that the server refused without closing it. A connection that is
 * already open isn't touched. */
export function createPool(options: mysql.PoolOptions, loginMs = POOL_LOGIN_MS): mysql.Pool {
  const limits = new Map<string, NodeJS.Timeout>();
  // mysql2 asks once for each connection.
  const stream = (asked: Asked) => {
    const socket = loginSocket(asked);
    const limit = setTimeout(() => endLogin(socket, loginMs), loginMs);
    socket.once("connect", () => limits.set(ends(socket), limit));
    socket.once("close", () => clearTimeout(limit));
    return socket;
  };
  const pool = mysql.createPool({ ...options, stream });
  // The connection has logged in. The one inside the promise pool says so.
  pool.pool.on("connection", (connection) => {
    const socket = socketOf(connection);
    if (!socket) return;
    clearTimeout(limits.get(ends(socket)));
    limits.delete(ends(socket));
  });
  return pool;
}
