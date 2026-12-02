import { getEggheadRuntime } from "./runtime";
import { reportGrantWriterReadiness } from "./subscriptions/grants/readiness";

export function register() {
  // Writer degradation cannot crash content or hide behind a runtime error.
  try {
    reportGrantWriterReadiness();
  } catch {
    console.error(
      JSON.stringify({
        event: "configuration_alarm",
        name: "subscription.grants.unready",
        reason: "writer_readiness_invalid",
      }),
    );
  }
  // Fundamental runtime safety is still a hard startup boundary.
  getEggheadRuntime();
}
