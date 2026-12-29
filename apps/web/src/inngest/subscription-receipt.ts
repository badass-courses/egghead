import { inngest } from "./client";
import { alertOnRetriesExhausted } from "./subscription-billing";
import { membershipTopic } from "../subscriptions/membership-events";
import { BILLING_SIGNAL_EVENT, OLD_PLAN_RECEIPT_EVENT } from "../subscriptions/webhook-contract";
import { handleReceiptEvent } from "../subscriptions/receipt/handler";
import { RECEIPT_SIGNAL } from "../subscriptions/receipt/old-plans";
import { receiptDependencies } from "../subscriptions/receipt/runtime";

export const RECEIPT_OWNER_WAIT = "5m";

/**
 * Rails' payment receipt for a CB-owned paid invoice (StripeMailer.stripe_customer_receipt).
 * The webhook publishes billing signals only for events CourseBuilder owns, and an event of
 * its own for a plan Rails still bills, once that receipt is ours. The receipt
 * journal makes it once per invoice; the idempotency key only spares the replay.
 */
export const subscriptionPaymentReceipt = inngest.createFunction(
  {
    id: "egghead-subscription-payment-receipt",
    name: "Egghead Subscription Payment Receipt",
    idempotency: "event.data.signal.objectId",
    onFailure: alertOnRetriesExhausted,
    concurrency: { limit: 1, key: "event.data.signal.objectId" },
  },
  [
    {
      event: membershipTopic(BILLING_SIGNAL_EVENT),
      if: `event.data.signal.type == '${RECEIPT_SIGNAL}'`,
    },
    { event: membershipTopic(OLD_PLAN_RECEIPT_EVENT) },
  ],
  async ({ event, step }) =>
    handleReceiptEvent(
      event,
      (name, work) => step.run(name, work),
      receiptDependencies((attempt) =>
        step.sleep(`wait for receipt owner ${attempt}`, RECEIPT_OWNER_WAIT),
      ),
    ),
);
