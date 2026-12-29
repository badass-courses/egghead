import { limitQueries } from "./db/query-limit";
import { getEnv } from "./env";
import { getEggheadRuntime } from "./runtime";
import { reportGrantWriterReadiness } from "./subscriptions/grants/readiness";

export function register() {
  // Here, because no script and no import ever runs this file. The setting is the way to turn it
  // off without a change in the code: set it to `off` and deploy the same commit again.
  if (getEnv("EGGHEAD_QUERY_LIMIT") !== "off") limitQueries();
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
