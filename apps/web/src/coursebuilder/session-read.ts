import { AsyncLocalStorage } from "node:async_hooks";

/** What stopped a session from being read: the database, a missing setting, or anything else. */
export type SessionReadFailure = "database" | "key" | "other";

type SessionRead = { failed: boolean };
const reads = new AsyncLocalStorage<SessionRead>();

/** A session that can't be read counts as "nobody" on every page. This tells the
 * one caller that asked, `watchSessionRead`, that it wasn't a real "nobody". */
export function noteSessionReadFailed() {
  const read = reads.getStore();
  if (read) read.failed = true;
}

/** The only trace such a failure leaves. A fixed line: never an address, id or error text. */
export function sessionReadFailed(kind: SessionReadFailure) {
  console.error(`[auth] A session could not be read kind=${kind}`);
  noteSessionReadFailed();
}

/** Runs `work`, and says whether a session read failed inside it. Each call has its own answer. */
export async function watchSessionRead<T>(work: () => Promise<T>) {
  const read: SessionRead = { failed: false };
  const value = await reads.run(read, work);
  return { value, failed: read.failed };
}
