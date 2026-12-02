import { getEggheadRuntime } from "./runtime";
import { reportGrantWriterReadiness } from "./subscriptions/grants/readiness";

export function register() {
  // Content must stay available even when the grant writer is degraded.
  try {
    getEggheadRuntime();
    reportGrantWriterReadiness();
  } catch {
    console.error(
      JSON.stringify({
        event: "configuration_alarm",
        name: "runtime.unready",
        reason: "runtime_configuration_invalid",
      }),
    );
  }
}
