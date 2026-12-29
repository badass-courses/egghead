import { inngest } from "./client";
import { alertScheduledOnRetriesExhausted } from "./subscription-billing";
import { reportSubscriptionReceipt } from "../subscriptions/alerts";
import { checkReceipts, reportReceiptCheck } from "../subscriptions/receipt/daily-check";
import { receiptSendingEnabled } from "../subscriptions/receipt/delivery";
import { receiptCheckDependencies } from "../subscriptions/receipt/runtime";

export const RECEIPT_CHECK_CRON = "TZ=America/Los_Angeles 0 8 * * *";
export const RECEIPT_CHECK_FUNCTION_ID = "egghead-subscription-receipt-check";
/** Before what couldn't be read is read once more. A short fault at Stripe is over by then. */
export const RECEIPT_CHECK_WAIT = "5m";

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
    if (!receiptSendingEnabled() && !process.env["EGGHEAD_RECEIPT_OLD_PLANS_FROM"]) {
      // So a morning without any line always means that nobody looked.
      await step.run("report", () => reportSubscriptionReceipt("receipt-check-disabled"));
      return { status: "disabled" as const };
    }
    const result = await checkReceipts(
      {
        run: (name, work) => step.run(name, work),
        sleep: () => step.sleep("wait before looking again", RECEIPT_CHECK_WAIT),
        open: () => receiptCheckDependencies(),
      },
      Math.floor((event.ts ?? Date.now()) / 1000),
    );
    await step.run("report", () => reportReceiptCheck(result));
    return { status: "checked" as const, missing: result.missing.length };
  },
);
