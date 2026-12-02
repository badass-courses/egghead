import { getEggheadRuntime } from "./runtime";
import { assertGrantWriterStartup } from "./subscriptions/grants/readiness";

export function register() {
  // Validate at Next startup, not on the first side-effecting request.
  getEggheadRuntime();
  assertGrantWriterStartup();
}
