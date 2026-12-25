import { setTimeout } from "node:timers/promises";
import { scheduleLoginOnlyEmail } from "./login-only-email";

// Warm calibration: p99 464.47 ms, max 594.93 ms with 30 ms per SQL,
// connection and transaction step. 700 ms covers that max plus 105.07 ms.
// Re-measure preview p99 AND max before public traffic. Token writes and mail
// now stay in after(); the bucket is only a safety net for identical reads.
export const LOGIN_ONLY_RESPONSE_FLOOR_MS = 700;
export const LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED = "[auth] Login-only response floor exceeded";
export const LOGIN_ONLY_MAX_HELD_REQUESTS = 50;
/** GitHub callbacks wait on GitHub, so they never use an email sign-in's slot. */
export const GITHUB_MAX_HELD_CALLBACKS = 20;

// Admission lifecycle: available -> held -> released; at 50 held, refuse
// immediately without parsing an address or touching identity storage. Slots
// are instance-local, not a distributed rate limiter. No waiting admission queue.
const held = new Set<symbol>();
const heldGithubCallbacks = new Set<symbol>();

async function waitUntil(deadline: number): Promise<void> {
  const remaining = deadline - performance.now();
  if (remaining > 0) {
    await setTimeout(Math.ceil(remaining));
    return waitUntil(deadline);
  }
}

export function startLoginOnlyResponseFloor({ alarm = true } = {}) {
  const startedAt = performance.now();
  return async () => {
    const elapsed = performance.now() - startedAt;
    if (alarm && elapsed > LOGIN_ONLY_RESPONSE_FLOOR_MS)
      scheduleLoginOnlyEmail(() => console.error(LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED));
    const bucket = Math.max(1, Math.ceil(elapsed / LOGIN_ONLY_RESPONSE_FLOOR_MS));
    await waitUntil(startedAt + bucket * LOGIN_ONLY_RESPONSE_FLOOR_MS);
  };
}

/** Acquire BEFORE body parsing/normalization. Release only after the bucket
 * wait, even on error. Calling finish twice cannot release someone else's slot.
 */
export function admitLoginOnlyRequest() {
  return admit(held, LOGIN_ONLY_MAX_HELD_REQUESTS, startLoginOnlyResponseFloor);
}

/** Same floor, separate slots. Three GitHub requests often outlast one bucket,
 * so an overrun here is normal and never alarms.
 */
export function admitGithubCallback() {
  return admit(heldGithubCallbacks, GITHUB_MAX_HELD_CALLBACKS, () =>
    startLoginOnlyResponseFloor({ alarm: false }),
  );
}

function admit(slots: Set<symbol>, limit: number, startFloor: () => () => Promise<void>) {
  if (slots.size >= limit) return null;
  const slot = Symbol();
  slots.add(slot);
  const finish = startFloor();
  return async () => {
    try {
      await finish();
    } finally {
      slots.delete(slot);
    }
  };
}
