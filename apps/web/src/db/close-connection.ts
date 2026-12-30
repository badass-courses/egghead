import type { Connection } from "mysql2";
import type mysql from "mysql2/promise";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";

/** How long the server may take to close after our goodbye. */
export const GOODBYE_MS = 2000;

/** No stricter than it has to be: a connection that isn't recognized here isn't closed for good. */
const isConnection = (inner: unknown): inner is Connection => inner instanceof EventEmitter;

/** The types leave out both the connection inside this one and its socket. */
export function inside(connection: object) {
  const inner: unknown = Reflect.get(connection, "connection");
  if (!isConnection(inner)) return null;
  const socket = socketOf(inner);
  return socket && { inner, socket };
}

/** The socket of a connection without a promise around it. */
export function socketOf(connection: object) {
  const socket: unknown = Reflect.get(connection, "stream");
  return socket instanceof Socket ? socket : null;
}

/**
 * Close a connection for good, whatever it is doing. mysql2's `destroy` only says goodbye: on
 * a dead network the socket stays open, and a statement that waits never ends. Here the
 * statement fails, and a pool gets its place back.
 *
 * The error for the socket has to be there. Over TLS, closing it without one makes mysql2 raise
 * a second error that nobody listens for, and that ends the process.
 */
export function closeNow(connection: Pick<mysql.Connection, "destroy">) {
  cut(connection, inside(connection));
}

/** The same for a connection without a promise around it. */
export function closeInnerNow(inner: Connection) {
  const socket = socketOf(inner);
  cut(inner, socket && { inner, socket });
}

function cut(connection: Pick<mysql.Connection, "destroy">, found: ReturnType<typeof inside>) {
  connection.destroy();
  if (!found || found.socket.destroyed) return;
  found.inner.on("error", () => {});
  found.socket.destroy(
    Object.assign(new Error("The connection was closed here"), { code: "CONNECTION_CLOSED_HERE" }),
  );
}

/** Close the connection for good if the server hasn't within two seconds of our goodbye, and
 * run `closed` once its socket is gone, whoever closed it. A statement that is still running
 * when `end` is called has those two seconds as well. */
export function endForSure(connection: mysql.Connection, closed: () => void) {
  const socket = inside(connection)?.socket;
  // Without a socket to listen to, nobody is made to wait for it.
  if (!socket || socket.destroyed) {
    closed();
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const saidGoodbye = () => {
    timer ??= setTimeout(() => closeNow(connection), GOODBYE_MS);
  };
  socket.once("close", () => {
    clearTimeout(timer);
    closed();
  });
  // Not the socket's word that all is sent: on a dead network that may never come, and `end`
  // waits behind a statement that hangs.
  const end = connection.end.bind(connection);
  connection.end = async () => {
    if (!socket.destroyed) saidGoodbye();
    return end();
  };
  const destroy = connection.destroy.bind(connection);
  connection.destroy = () => {
    if (!socket.destroyed) saidGoodbye();
    destroy();
  };
}
