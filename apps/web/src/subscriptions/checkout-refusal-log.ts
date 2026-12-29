import { checkoutSupportReference, reportSubscriptionWarning } from "./alerts";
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
  | "old-plan-missing"
  | "customer-missing"
  | "plans-unread"
  | "charges-unread"
  | "invoices-unread"
  | "owner-unread"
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

/** Why delivery's billing check holds an order that is already paid. */
export type CheckoutHoldCause =
  | BillingRefusal["refused"]
  /** A plan ended between the start and the payment, so nobody asked routing. */
  | "ended-since-start"
  /** Another plan under the address Stripe has for the payer. */
  | "payer-address"
  /** The account's address has too many Stripe customers to read. */
  | "too-many-customers"
  | "old-site-unread"
  | "imported-access";

/** Beside the hold's own alert, which says only that billing needs a look. The
 * reference is the alert's. A line that can't be logged never changes the hold. */
export function reportCheckoutHeld(sessionId: string, cause: CheckoutHoldCause) {
  try {
    reportSubscriptionWarning("checkout-held", {
      sessionSuffix: checkoutSupportReference(sessionId),
      cause,
    });
  } catch {
    // The order is still held.
  }
}
