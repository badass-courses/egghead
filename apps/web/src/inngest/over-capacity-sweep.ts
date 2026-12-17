import { inngest } from "./client";
import { reportSubscriptionAlert } from "../subscriptions/alerts";
import { sweepOverCapacity } from "../subscriptions/over-capacity-sweep";

export const OVER_CAPACITY_SWEEP_CRON = "TZ=UTC 41 15 * * *";
export const OVER_CAPACITY_SWEEP_FUNCTION_ID = "team-over-capacity-sweep";

/**
 * Value-free and fixed: the function id only. An error's name is set by whoever
 * threw it, so it is not a code the desk can trust (Sol, chunk 2 r1).
 */
export function alertOverCapacitySweepFailure(_failure: { error: unknown }) {
  reportSubscriptionAlert("team-over-capacity-sweep-retries-exhausted", {
    function: OVER_CAPACITY_SWEEP_FUNCTION_ID,
  });
}

/**
 * Daily backstop for `alert=team-over-capacity` (team-seats S5 runner §5): a
 * lost entry alert is raised again for every handed-over team still over its
 * seats. Read-only; runs with membership writes off.
 */
export const teamOverCapacitySweep = inngest.createFunction(
  {
    id: OVER_CAPACITY_SWEEP_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: alertOverCapacitySweepFailure,
  },
  { cron: OVER_CAPACITY_SWEEP_CRON },
  async ({ step }) =>
    step.run("sweep-over-capacity-teams", async () => {
      const result = await sweepOverCapacity();
      return { ...result, overCapacity: result.overCapacity.length };
    }),
);
