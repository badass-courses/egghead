import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";

type StripeClient = StripePaymentAdapter["stripe"];

/** Stripe never bills or reactivates a subscription in one of these. */
const ENDED = new Set(["incomplete_expired", "canceled"]);

type Wait = { reads?: number; pauseMs?: number; pause?: (ms: number) => Promise<void> };

/**
 * After closing a session whose card was declined, Stripe ends its incomplete
 * subscription a moment later, not in the same response. Read it back a few
 * times, briefly, one read after another. `false` means it has not ended yet;
 * the caller answers so a retry works, and never treats `incomplete` as ended.
 */
export async function awaitSubscriptionEnd(
  stripe: StripeClient,
  subscriptionId: string,
  {
    reads = 5,
    pauseMs = 400,
    pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: Wait = {},
): Promise<boolean> {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (ENDED.has(subscription.status)) return true;
  if (reads <= 1) return false;
  await pause(pauseMs);
  return awaitSubscriptionEnd(stripe, subscriptionId, { reads: reads - 1, pauseMs, pause });
}
