import { inngest } from "./client";
import { reportSubscriptionAlert, safeFixedErrorMessage } from "../subscriptions/alerts";
import { z } from "zod";
const recoveryFailure = z.object({
  data: z.object({
    function_id: z.string(),
    run_id: z.string(),
    event: z.object({ name: z.string() }),
  }),
});
export function alertGrantRecoveryFailure({ error, event }: { error: unknown; event: unknown }) {
  const parsed = recoveryFailure.safeParse(event);
  const message = safeFixedErrorMessage(error, event);
  reportSubscriptionAlert("grant-recovery-retries-exhausted", {
    function: GRANT_RECOVERY_FUNCTION_ID,
    failureFunction: parsed.success ? parsed.data.data.function_id : null,
    error: error instanceof Error ? error.name : "UnknownError",
    ...(message !== null ? { message } : {}),
    envelope: parsed.success ? "valid" : "unknown",
  });
}
import { grantDependencies } from "../subscriptions/grants/configuration";
import {
  configurationRecoveryEnabled,
  recoverConfigurationGrantEvent,
  runScheduledGrantRecovery,
} from "../subscriptions/grants/scheduled-recovery";
export const GRANT_RECOVERY_CRON = "0 * * * *";
export const GRANT_RECOVERY_FUNCTION_ID = "grant-configuration-recovery";
export const grantConfigurationRecovery = inngest.createFunction(
  {
    id: GRANT_RECOVERY_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: alertGrantRecoveryFailure,
  },
  { cron: GRANT_RECOVERY_CRON },
  async ({ step }) => {
    const now = Date.now();
    return runScheduledGrantRecovery({
      enabled: () => configurationRecoveryEnabled(),
      now,
      discover: (from, to) =>
        step.run("configuration-parks-in-retention", async () => {
          if (!configurationRecoveryEnabled()) return [];
          return grantDependencies().store.configurationPending(from, to);
        }),
      recover: (eventId, from, to) =>
        step.run("recover-" + eventId, () =>
          recoverConfigurationGrantEvent({ eventId, from, to, now: Date.now() }),
        ),
    });
  },
);
