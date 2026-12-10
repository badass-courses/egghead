import { setTimeout } from "node:timers/promises";
import { scheduleLoginOnlyEmail } from "./login-only-email";

// Warm calibration: p99 464.47 ms, max 594.93 ms with 30 ms per SQL,
// connection and transaction step. 700 ms covers that max plus 105.07 ms.
// Re-measure preview p99 AND max before public traffic. Token writes and mail
// now stay in after(); the bucket is only a safety net for identical reads.
export const LOGIN_ONLY_RESPONSE_FLOOR_MS = 700;
export const LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED = "[auth] Login-only response floor exceeded";
export const LOGIN_ONLY_MAX_HELD_REQUESTS = 50;

// Admission lifecycle: available -> held -> released; at 50 held, refuse
// immediately without parsing an address or touching identity storage. Slots
// are instance-local, not a distributed rate limiter. No waiting admission queue.
const held = new Set<symbol>();

async function waitUntil(deadline: number): Promise<void> {
  const remaining = deadline - performance.now();
  if (remaining > 0) {
    await setTimeout(Math.ceil(remaining));
    return waitUntil(deadline);
  }
}

export function startLoginOnlyResponseFloor() {
  const startedAt = performance.now();
  return async () => {
    const elapsed = performance.now() - startedAt;
    if (elapsed > LOGIN_ONLY_RESPONSE_FLOOR_MS)
      scheduleLoginOnlyEmail(() => console.error(LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED));
    const bucket = Math.max(1, Math.ceil(elapsed / LOGIN_ONLY_RESPONSE_FLOOR_MS));
    await waitUntil(startedAt + bucket * LOGIN_ONLY_RESPONSE_FLOOR_MS);
  };
}

/** Acquire BEFORE body parsing/normalization. Release only after the bucket
 * wait, even on error. Calling finish twice cannot release someone else's slot.
 */
export function admitLoginOnlyRequest() {
  if (held.size >= LOGIN_ONLY_MAX_HELD_REQUESTS) return null;
  const slot = Symbol();
  held.add(slot);
  const finish = startLoginOnlyResponseFloor();
  return async () => {
    try {
      await finish();
    } finally {
      held.delete(slot);
    }
  };
}
