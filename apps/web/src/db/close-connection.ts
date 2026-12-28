import type mysql from "mysql2/promise";
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";

/** How long the server may take to close after our goodbye. */
export const GOODBYE_MS = 2000;

/** The types leave out both the connection inside this one and its socket. */
function inside(connection: object) {
  const inner: unknown = Reflect.get(connection, "connection");
  if (!(inner instanceof EventEmitter)) return null;
  const socket: unknown = Reflect.get(inner, "stream");
  return socket instanceof Duplex ? { inner, socket } : null;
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
  connection.destroy();
  const found = inside(connection);
  if (!found || found.socket.destroyed) return;
  found.inner.on("error", () => {});
  found.socket.destroy(
    Object.assign(new Error("The connection was closed here"), { code: "CONNECTION_CLOSED_HERE" }),
  );
}

/** Close the connection for good if the server hasn't within two seconds of our goodbye, and
 * run `closed` once its socket is gone, whoever closed it. */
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
  // `destroy` ends the socket. `end` doesn't, and it waits behind a statement that hangs.
  socket.once("finish", saidGoodbye);
  const end = connection.end.bind(connection);
  connection.end = async () => {
    if (!socket.destroyed) saidGoodbye();
    return end();
  };
}
