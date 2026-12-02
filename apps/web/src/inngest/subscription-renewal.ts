import { inngest } from "./client";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { chicagoDay } from "../subscriptions/renewal/policy";
import { attemptRenewal, renewalCandidates } from "../subscriptions/renewal/handler";
import { renewalDependencies, renewalSendingEnabled } from "../subscriptions/renewal/runtime";

export const RENEWAL_CRON = "TZ=America/Chicago 10 0 * * *";

export const yearlySubscriptionRenewal = inngest.createFunction(
  { id: "yearly-subscription-renewal", retries: 3, concurrency: { limit: 1 } },
  { cron: RENEWAL_CRON },
  async ({ event, step }) => {
    if (!renewalSendingEnabled()) return { status: "disabled" };
    // Use the scheduled event clock so a retry across midnight keeps its Chicago day.
    if (event.ts === undefined) throw new Error("Renewal schedule timestamp missing");
    const day = chicagoDay(new Date(event.ts));
    const candidates = await step.run("stripe-yearly-renewals", async () => {
      const runtime = await renewalDependencies();
      try {
        return await renewalCandidates(runtime.deps, day);
      } finally {
        await runtime.close();
      }
    });
    const statuses = await mapInOrder(candidates, (candidate) =>
      step.run(`renewal-${candidate.subscriptionId}-${candidate.periodEnd}`, async () => {
        const runtime = await renewalDependencies();
        try {
          return await attemptRenewal(runtime.deps, candidate, day);
        } finally {
          await runtime.close();
        }
      }),
    );
    const counts: Record<string, number> = {};
    for (const status of statuses) {
      counts[status] = (counts[status] ?? 0) + 1;
    }
    console.info(JSON.stringify({ name: "subscription.renewal.batch", day, counts }));
    return { day, counts };
  },
);
