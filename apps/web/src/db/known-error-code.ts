/** What a failed write most likely is: not allowed, busy, or no connection. */
const KNOWN = new Set([
  "ER_ACCESS_DENIED_ERROR",
  "ER_COLUMNACCESS_DENIED_ERROR",
  "ER_LOCK_DEADLOCK",
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_OPTION_PREVENTS_STATEMENT",
  "ER_TABLEACCESS_DENIED_ERROR",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "PROTOCOL_CONNECTION_LOST",
]);

/** A code safe to log. The message is never logged: it can hold a member's values. */
export function knownErrorCode(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && KNOWN.has(code) ? code : "other";
}
