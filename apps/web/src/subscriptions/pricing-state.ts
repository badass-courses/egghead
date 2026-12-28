import { membershipWritesAllowed } from "./write-policy";

export type PricingPanel =
  | "current"
  | "over-capacity"
  | "payment-problem"
  | "closed"
  | "options"
  | "unavailable";

/**
 * What the pricing page offers. Checkout only opens where the membership writer
 * can fulfil it; elsewhere (beta and production until cutover) the page shows a
 * plain closed state instead of a Subscribe button that would always fail.
 */
export function pricingPanel(input: {
  hasCurrentSubscription: boolean;
  optionCount: number;
  checkoutOpen?: boolean;
  /**
   * The current subscription is a team this user owns with more members than
   * paid seats (an unplanned seat cut). Access continues; the owner picks who stays.
   */
  ownedTeamOverCapacity?: boolean;
  /** The payment for the current subscription failed, and this user has no library access. */
  paymentProblem?: boolean;
}): PricingPanel {
  if (input.hasCurrentSubscription && input.ownedTeamOverCapacity) return "over-capacity";
  if (input.hasCurrentSubscription && input.paymentProblem) return "payment-problem";
  if (input.hasCurrentSubscription) return "current";
  if (!(input.checkoutOpen ?? membershipWritesAllowed())) return "closed";
  return input.optionCount > 0 ? "options" : "unavailable";
}
