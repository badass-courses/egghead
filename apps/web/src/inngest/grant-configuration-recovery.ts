import { inngest } from "./client";
import { alertOnRetriesExhausted } from "./subscription-billing";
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
    onFailure: ({ error }) =>
      alertOnRetriesExhausted({
        error,
        event: { data: { event: { name: GRANT_RECOVERY_FUNCTION_ID } } },
      }),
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
