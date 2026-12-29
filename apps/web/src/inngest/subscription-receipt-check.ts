import { inngest } from "./client";
import { alertScheduledOnRetriesExhausted } from "./subscription-billing";
import { checkReceipts, reportReceiptCheck } from "../subscriptions/receipt/daily-check";
import { receiptSendingEnabled } from "../subscriptions/receipt/delivery";
import { receiptCheckDependencies } from "../subscriptions/receipt/runtime";

export const RECEIPT_CHECK_CRON = "TZ=America/Los_Angeles 0 8 * * *";
export const RECEIPT_CHECK_FUNCTION_ID = "egghead-subscription-receipt-check";

/** Every morning: did each payment of the last two days get its receipt? Reads only. */
export const subscriptionReceiptCheck = inngest.createFunction(
  {
    id: RECEIPT_CHECK_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: alertScheduledOnRetriesExhausted(RECEIPT_CHECK_FUNCTION_ID),
  },
  { cron: RECEIPT_CHECK_CRON },
  async ({ event, step }) => {
    // Rails is silent about its plans from the agreed moment on, whether we send or not.
    if (!receiptSendingEnabled() && !process.env["EGGHEAD_RECEIPT_OLD_PLANS_FROM"])
      return { status: "disabled" as const };
    const result = await step.run("check receipts", async () => {
      const deps = await receiptCheckDependencies();
      try {
        return await checkReceipts(deps, Math.floor((event.ts ?? Date.now()) / 1000));
      } finally {
        await deps.close();
      }
    });
    await step.run("report", () => reportReceiptCheck(result));
    return { status: "checked" as const, missing: result.missing.length };
  },
);
