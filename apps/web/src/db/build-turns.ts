import { setTimeout as pause } from "node:timers/promises";

/** A build worker makes several pages at a time, and every read opens its own
 * connection. The database serves members meanwhile, so the rest wait their turn. */
export const BUILD_OPEN = 3;

/** A few reads open a second connection while they hold the first, so waiting without
 * an end could block them all. After this long a read goes ahead. With a server that never
 * answers, that is 48 seconds for one connection. Next gives a cached read 54, so a read
 * that needs two, one after the other, can still run out of time. */
export const BUILD_WAIT_MS = 10_000;

/** Turns for `most` holders at once. `take` resolves with the way to give the turn
 * back, which counts once however often it is called. `ahead` hears of each one that
 * went ahead without a turn. */
export function turns(most: number, waitMs: number, ahead: () => void) {
  let taken = 0;
  const waiting = new Set<() => void>();

  const give = () => {
    taken -= 1;
    const [first] = waiting;
    if (first && taken < most) first();
  };

  const wait = async () => {
    const called = new AbortController();
    const go = () => {
      waiting.delete(go);
      taken += 1;
      called.abort();
    };
    waiting.add(go);
    // Being called ends the pause early, with an error that says only that.
    await pause(waitMs, undefined, { signal: called.signal }).catch(() => undefined);
    if (!waiting.has(go)) return;
    go();
    ahead();
  };

  return async function take() {
    if (taken < most) taken += 1;
    else await wait();
    let given = false;
    return () => {
      if (given) return;
      given = true;
      give();
    };
  };
}
