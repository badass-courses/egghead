import { reportSubscriptionWarning } from "./alerts";
import type { BillingRefusal, UnlinkedRefusal } from "./lapsed-returner";

/** What a buyer who is turned away gets to see. */
export type CheckoutRefusalReason =
  | "missing-email"
  | "contact-support"
  | "existing"
  | "already-covered"
  | "billing-elsewhere"
  | "checkout-retry";
/** The rule that turned them away. Fixed words only, so no line can carry an
 * address or an id. CHECKOUT.md says what each one means. */
export type CheckoutRefusalCause =
  | "missing-email"
  | "unverified"
  | "address-changed"
  | "held-payment"
  | "current-plan"
  | "library-access"
  | "old-site-plan"
  | "old-site-unread"
  | "charges-unread"
  | UnlinkedRefusal
  | BillingRefusal["refused"]
  | "team-owner"
  | "team-identity"
  | "team-earlier-checkout"
  | "team-attempt-blocked"
  | "team-earlier-plan"
  | "team-other-billing"
  | "team-previous-session"
  | "team-not-opened";

/** A buyer turned away: what they were told, and the rule behind it. A line that
 * can't be logged never changes that answer. */
export function reportCheckoutRefused(reason: CheckoutRefusalReason, cause: CheckoutRefusalCause) {
  try {
    reportSubscriptionWarning("checkout-refused", { reason, cause });
  } catch {
    // The buyer still gets their answer.
  }
}
