import { inngest } from "./client";
import { reportSubscriptionAlert } from "../subscriptions/alerts";
import { chicagoDay } from "../subscriptions/renewal/policy";
import { attemptRenewal, renewalCandidates } from "../subscriptions/renewal/handler";
import { runRenewalBatch } from "../subscriptions/renewal/batch";
import { renewalDependencies, renewalSendingEnabled } from "../subscriptions/renewal/runtime";

export const RENEWAL_CRON = "TZ=America/Chicago 10 0 * * *";

export const yearlySubscriptionRenewal = inngest.createFunction(
  { id: "yearly-subscription-renewal", retries: 3, concurrency: { limit: 1 } },
  { cron: RENEWAL_CRON },
  async ({ event, step }) => {
    if (!renewalSendingEnabled()) return { status: "disabled" };
    // Scheduled clock keeps retries across midnight on the same Chicago windows.
    if (event.ts === undefined) throw new Error("Renewal schedule timestamp missing");
    const firstDay = process.env["EGGHEAD_RENEWAL_FIRST_DAY"];
    if (!firstDay) {
      reportSubscriptionAlert("renewal-cutover-day-missing");
      return { status: "failed", counts: { failed: 1 } };
    }
    const result = await runRenewalBatch({
      firstDay,
      day: chicagoDay(new Date(event.ts)),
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
    });
    console.info(JSON.stringify({ name: "subscription.renewal.batch", ...result }));
    return result;
  },
);
