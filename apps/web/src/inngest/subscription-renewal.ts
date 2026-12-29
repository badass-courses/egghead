import { inngest } from "./client";
import { alertOnRetriesExhausted } from "./subscription-billing";
import { attemptRenewal, renewalCandidates } from "../subscriptions/renewal/handler";
import { emitRenewalReport, runScheduledRenewals } from "../subscriptions/renewal/batch";
import baseline from "../subscriptions/renewal/rails-baseline.json";
import { renewalDependencies, renewalSendingEnabled } from "../subscriptions/renewal/runtime";

export const RENEWAL_CRON = "TZ=America/Chicago 10 0 * * *";

export const RENEWAL_FUNCTION_ID = "yearly-subscription-renewal";
export function alertRenewalOnRetriesExhausted({
  error,
  event,
}: {
  error: unknown;
  event: unknown;
}) {
  // The cron event name identifies the timer, not the function that failed.
  const data = typeof event === "object" && event !== null ? Reflect.get(event, "data") : undefined;
  const eventError =
    typeof data === "object" && data !== null ? Reflect.get(data, "error") : undefined;
  alertOnRetriesExhausted({
    error,
    event: { data: { error: eventError, event: { name: RENEWAL_FUNCTION_ID } } },
  });
}
export const RENEWAL_FUNCTION_OPTIONS = {
  id: RENEWAL_FUNCTION_ID,
  retries: 3,
  concurrency: { limit: 1 },
  onFailure: alertRenewalOnRetriesExhausted,
} as const;
export const yearlySubscriptionRenewal = inngest.createFunction(
  RENEWAL_FUNCTION_OPTIONS,
  { cron: RENEWAL_CRON },
  async ({ event, step }) => {
    return runScheduledRenewals({
      timestamp: event.ts,
      firstDay: process.env["EGGHEAD_RENEWAL_FIRST_DAY"],
      untilDay: process.env["EGGHEAD_RENEWAL_UNTIL_DAY"],
      baselineTotal: baseline.total,
      enabled: renewalSendingEnabled,
      discover: (day) =>
        step.run(`stripe-yearly-renewals-${day}`, async () => {
          const runtime = await renewalDependencies();
          try {
            return await renewalCandidates(runtime.deps, day);
          } finally {
            await runtime.close();
          }
        }),
      attempt: (candidate, day) =>
        step.run(`renewal-${candidate.subscriptionId}-${candidate.periodEnd}`, async () => {
          const runtime = await renewalDependencies();
          try {
            return await attemptRenewal(runtime.deps, candidate, day);
          } finally {
            await runtime.close();
          }
        }),
      backlog: () =>
        step.run("renewal-unresolved-journal", async () => {
          const runtime = await renewalDependencies();
          try {
            return await runtime.deps.journal.unresolved();
          } finally {
            await runtime.close();
          }
        }),
      report: async (output) => {
        await step.run("renewal-report", () => emitRenewalReport(output));
      },
    });
  },
);
