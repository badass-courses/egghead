// What access:delta:rollback says about an error, and whether the same command can go on.
import { z } from "zod";

import { errorChain } from "./access-delta-run";

/** Server shutdown, lock wait, deadlock, and a statement or transaction that ran out of time. */
const RETRY_ERRNOS = new Set<unknown>([1053, 1205, 1213, 1317, 3024]);
const RETRY_CODES = new Set<unknown>([
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

/** The driver's own error for a connection that is gone has no code, only this mark. */
const isGone = (link: object) =>
  Reflect.get(link, "fatal") === true && Reflect.get(link, "code") === undefined;

/** The database ended it. What is left is read again on the next run, so that is safe. */
export function isRetryable(error: unknown) {
  return errorChain(error).some(
    (link) =>
      RETRY_ERRNOS.has(Reflect.get(link, "errno")) ||
      RETRY_CODES.has(Reflect.get(link, "code")) ||
      isGone(link) ||
      /exceeded timeout/.test(String(Reflect.get(link, "sqlMessage"))),
  );
}

/**
 * Only this tool's own errors are printed as they are. Any other text can hold a statement
 * with its values, or a piece of a file, and those are people's rows.
 */
export function describeError(error: unknown) {
  const chain = errorChain(error);
  const first = (key: string) =>
    chain.map((link) => Reflect.get(link, key)).find((value) => value !== undefined);
  const [errno, code, call] = [first("errno"), first("code"), first("syscall")];
  if (String(code).startsWith("ERR_PARSE_ARGS"))
    return "an option it doesn't know, or one without its value: run it without options for the usage";
  if (call !== undefined && code !== undefined && !RETRY_CODES.has(code))
    return `file or system error ${String(code)} (${String(call)})`;
  const id = [code, errno].filter((value) => value !== undefined).join(" ");
  if (id !== "") return `database error ${id}`;
  if (chain.some(isGone)) return "database error, the connection is gone";
  const [own] = chain;
  if (own instanceof SyntaxError || own instanceof z.ZodError)
    return "a file it needs isn't in the right form: the plan, the cursor or the list of users";
  if (chain.length !== 1 || !(own instanceof Error) || own.message.startsWith("Failed query"))
    return "an error without a number";
  return own.message;
}
