import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { getMembershipStripeProvider } from "../coursebuilder/stripe-provider";
import { reportSubscriptionAlert, reportSubscriptionReceipt } from "../subscriptions/alerts";
import { endDisputedPlan } from "../subscriptions/builder-payments";
import { ENDED_PLAN_STATUSES } from "../subscriptions/dispute-cancel";
import { membershipDeliveryAllowed } from "../subscriptions/write-policy";
import { inngest } from "./client";
import { skipBlockedWrites } from "./subscription-billing";

/** Three Stripe ids with commas between them: a dispute the bank won, its customer, and the
 * plan it was about, which has to be over. */
export const DISPUTE_PATH_SETTING = "EGGHEAD_DISPUTE_PATH_CHECK";
export const DISPUTE_PATH_CRON = "TZ=America/Los_Angeles 15 8 * * *";
export const DISPUTE_PATH_FUNCTION_ID = "egghead-dispute-path-check";
const CODE = "dispute-path-check";

/** Worth another try. The first word a person reads once the tries are used up. */
const RETRIED = ["web-not-ready", "plan-unread", "builder-refused"] as const;
type Retried = (typeof RETRIED)[number];
const failed = (reason: Retried) => new Error(`${CODE}: ${reason}`);
/** Inngest hands a failed step's error on as plain data, so only its message is left. */
function reasonOf(error: unknown) {
  const message: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "message") : null;
  return RETRIED.find((reason) => message === `${CODE}: ${reason}`) ?? "unknown";
}

const settingSchema = z.tuple([
  z.string().regex(/^(dp|du)_[a-zA-Z0-9]+$/),
  z.string().regex(/^cus_[a-zA-Z0-9]+$/),
  z.string().regex(/^sub_[a-zA-Z0-9]+$/),
]);

async function planStatus(id: string) {
  const adapter = getMembershipStripeProvider()?.options.paymentsAdapter;
  if (!(adapter instanceof StripePaymentAdapter)) throw failed("web-not-ready");
  try {
    const plan: unknown = await adapter.stripe.subscriptions.retrieve(id);
    return z.object({ id: z.literal(id), status: z.string() }).parse(plan).status;
  } catch {
    // The alarm needs no more than that the plan's status isn't known.
    throw failed("plan-unread");
  }
}

function writesAllowed() {
  try {
    return membershipDeliveryAllowed();
  } catch {
    // A real dispute would fail here, too.
    throw failed("web-not-ready");
  }
}

/** Says what it found itself, unless another try could still help: then it throws. */
async function checkDisputePath(setting: string) {
  const alert = (reason: string) => {
    reportSubscriptionAlert(CODE, { reason });
    return reason;
  };
  // Every other job only waits then. But a real dispute would end nothing, so somebody has
  // to hear it, during a planned pause too.
  if (skipBlockedWrites(writesAllowed, { function: DISPUTE_PATH_FUNCTION_ID }))
    return alert("writes-blocked");
  const ids = settingSchema.safeParse(setting.split(",").map((id) => id.trim()));
  if (!ids.success) return alert("setting-malformed");
  const [disputeId, customerId, subscriptionId] = ids.data;
  // Builder ends a plan that runs. This read is what keeps the check from ever asking for
  // that, so it comes right before the request, on every try. An ended plan stays ended.
  if (!ENDED_PLAN_STATUSES.has(await planStatus(subscriptionId))) return alert("plan-not-over");
  const answer = await endDisputedPlan({ disputeId, customerId, subscriptionId }).catch(() => {
    throw failed("builder-refused");
  });
  // No other try after a wrong answer: after `cancelled`, the next one would look fine.
  if (answer !== "already-canceled") return alert(answer);
  reportSubscriptionReceipt(CODE);
  return "works";
}

/**
 * Every morning: would a plan end if a bank took a payment back today? That happens so
 * rarely that a broken key could go unnoticed for weeks. So web asks builder, exactly as
 * after a real dispute, to end a plan that ended long ago.
 */
export const disputePathCheck = inngest.createFunction(
  {
    id: DISPUTE_PATH_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: ({ error }) => reportSubscriptionAlert(CODE, { reason: reasonOf(error) }),
  },
  { cron: DISPUTE_PATH_CRON },
  async ({ step }) => {
    const setting = process.env[DISPUTE_PATH_SETTING];
    if (!setting) return { status: "off" as const };
    return { status: await step.run("check", () => checkDisputePath(setting)) };
  },
);
