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

/** The one line a failed read leaves. Fixed text: never an address, id or error text. */
export function sessionReadFailed(kind: SessionReadFailure) {
  noteSessionReadFailed();
  try {
    console.error(`[auth] A session could not be read kind=${kind}`);
  } catch {
    // The storage calls this while a sign-in runs. A console that can't write mustn't stop it.
  }
}

/** Runs `work`, and says whether a session read failed inside it. Each call has its own answer. */
export async function watchSessionRead<T>(work: () => Promise<T>) {
  const read: SessionRead = { failed: false };
  const value = await reads.run(read, work);
  return { value, failed: read.failed };
}

/** Auth.js takes a session it couldn't read for one that's gone: it answers `null` and clears
 * the cookie, so a short fault would sign the member out. A failed read is a 503 instead. */
export function keepUnreadSession<Request>(handler: (request: Request) => Promise<Response>) {
  return async (request: Request) => {
    const { value: answer, failed } = await watchSessionRead(() => handler(request));
    // A refusal stays. So does a member's own answer: then only extending the session failed.
    if (!failed || !answer.ok || (await answer.clone().text()) !== "null") return answer;
    return Response.json({ error: "Session unavailable" }, { status: 503 });
  };
}
