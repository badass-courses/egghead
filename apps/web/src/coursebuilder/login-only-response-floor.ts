import { setTimeout } from "node:timers/promises";

// Calibration: 100 warm member requests, 30 ms per SQL/connection/transaction
// step, yielded p99 464.47 ms. 550 ms adds 85.53 ms (~18%) scheduling margin.
// This covers the fixed eligibility reads AND the member-only transaction.
// Outlier stalls can exceed p99; signal them below. See LOGIN-ONLY-CANARY.md.
// Mail is excluded: it remains in after(). Never move token issuance there.
export const LOGIN_ONLY_RESPONSE_FLOOR_MS = 550;
export const LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED = "[auth] Login-only response floor exceeded";

async function waitForFloor(startedAt: number): Promise<void> {
  const remaining = LOGIN_ONLY_RESPONSE_FLOOR_MS - (performance.now() - startedAt);
  if (remaining > 0) {
    await setTimeout(Math.ceil(remaining));
    return waitForFloor(startedAt);
  }
}

/** Start at the surface entry, finish in finally before returning/redirecting.
 * Use monotonic time; wall-clock adjustments cannot shorten the floor.
 */
export function startLoginOnlyResponseFloor() {
  const startedAt = performance.now();
  return async () => {
    const elapsed = performance.now() - startedAt;
    if (elapsed > LOGIN_ONLY_RESPONSE_FLOOR_MS) console.error(LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED);
    await waitForFloor(startedAt);
  };
}
