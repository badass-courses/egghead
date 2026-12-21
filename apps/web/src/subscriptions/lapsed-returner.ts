import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { normalizeLegacyIdentityEmail } from "../signup/legacy-identity-hmac";
import { isAsciiEmail } from "../signup/stored-email";
import {
  mysqlSignupRouteReaders,
  resolveMembershipIdentity,
  type SignupRouteReaders,
} from "../signup/signup-route";
import { getMembershipSqlClient } from "./database";
import { billingOverlap } from "./pilot";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";

/**
 * The second half of a lapsed Rails payer's fresh-customer checkout, run only
 * when billingOverlap found ended egghead subscriptions and nothing else.
 * Stripe says the old plan ended; this asks the same questions routing asks:
 * - any suppression row, lifted or not (a lift restores Rails access, not a
 *   CB purchase);
 * - the legacy index, read only from a fresh, completed run under this key.
 *   It is the tiebreaker: a live Rails subscription there refuses even when
 *   Stripe shows the plan ended, and an unavailable or ambiguous index
 *   refuses too.
 * A signed-in buyer must also resolve to their own existing CB account.
 * Read failures throw a value-free SignupRouteReadFailed; never a clearance.
 */
export async function lapsedReturnerCleared(
  email: string,
  buyer: "signed-in" | "guest",
  readers: SignupRouteReaders = mysqlSignupRouteReaders(getMembershipSqlClient()),
  now: number = Date.now(),
): Promise<boolean> {
  const emailNormalized = normalizeSuppressionEmail(email);
  // ASCII is checked before lowercasing too: U+212A KELVIN SIGN lowercases to "k".
  if (
    !Array.from(email).every((char) => char.charCodeAt(0) <= 0x7f) ||
    !emailNormalized ||
    !isAsciiEmail(emailNormalized) ||
    normalizeLegacyIdentityEmail(emailNormalized) !== emailNormalized
  )
    return false;
  const route = await resolveMembershipIdentity({ emailNormalized, now }, readers);
  if (route.kind === "rails") return false;
  return buyer === "guest" || route.kind === "existing_cb_account";
}

/**
 * The billing check at a fresh-customer checkout start, signed-in or guest.
 * True refuses with billing-elsewhere: live or owing egghead billing, or an
 * ended-only history that routing's checks do not clear.
 */
export async function checkoutBillingRefused(
  stripe: StripePaymentAdapter["stripe"],
  email: string,
  buyer: "signed-in" | "guest",
  options: { readonly customerId?: string | undefined; readonly readers?: SignupRouteReaders } = {},
): Promise<boolean> {
  const billing = await billingOverlap(stripe, email, options.customerId);
  if (billing !== "ended") return billing === "overlap";
  return !(await lapsedReturnerCleared(email, buyer, options.readers));
}
