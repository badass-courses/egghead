import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { readSessionBilling } from "@egghead/core/session-billing";
import { z } from "zod";
import { signupIdentityHmac } from "../signup/native-signup-runtime";
import { safeErrorSummary } from "./alerts";
import type { getMembershipServices } from "./catalog";
import { findMembershipCustomer } from "./checkout";
import { getMembershipDatabase } from "./database";
import { withReservation } from "./individual-settle";
import { readPaymentPin, type PaymentAttempt } from "./team-attempt";
import { lockIdentity, personalOrgId, releaseUnpinnedAttempt } from "./team-attempt-store";
import { closeTeamAttempt } from "./team-checkout";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;

export const TEAM_ATTEMPT_SETTLED = "[individual] Cleared an abandoned team checkout";
export const TEAM_ATTEMPT_LEFT = "[individual] Kept a team checkout attempt";

// A team attempt's mirror on the personal organization. It never expires on its own.
const mirror = z.object({ paymentVersion: z.literal(1), token: z.uuid() });

/**
 * Before a signed-in individual checkout, settle this buyer's own team attempt
 * whose mirror holds the personal organization, so an abandoned team checkout
 * does not leave them "pending" for good:
 * - no session and no pinned expiry: it never reached Stripe, so release it;
 * - a recorded session: close it through builder and record the expiry, as a
 *   team buyer who changes seats does. That drops the mirror;
 * - anything else (pinned with no session, paid, parked, another attempt, an
 *   unreadable pin or Stripe error): leave it. The individual flow then says
 *   another checkout is pending, or the billing check refuses, as before.
 * Runs before the billing check: a card declined on the team session leaves an
 * incomplete plan on the buyer's own customer, which that check refuses. Builder
 * answers a close only once that plan has ended and its invoice is void, and web
 * reads it back again. A close builder refuses, for a plan still ending or any
 * other reason, is `pending`: the attempt stays open, so a retry settles it, and
 * the billing check never calls a half-ended team plan other billing. Only a
 * refused close whose session shows a paid invoice goes on to that check, which
 * then refuses a second payment.
 * Reads the personal organization by id and never creates it.
 */
export async function settleTeamMirror(
  services: Services,
  user: { id: string; email: string },
  requestOrigin: string | null,
): Promise<"proceed" | "pending"> {
  const organizationId = personalOrgId(user.id);
  const held = mirror.safeParse((await withReservation(organizationId, () => false)).value);
  if (!held.success) return "proceed";
  try {
    const identityHmac = await signupIdentityHmac(normalizeSuppressionEmail(user.email));
    const row = await getMembershipDatabase().transaction((tx) => lockIdentity(tx, identityHmac));
    if (!row || row.userId !== user.id || !row.attemptOrder) return left("not-this-buyer");
    const pin = readPaymentPin(row.attemptOrder);
    if (pin.id !== held.data.token) return left("not-this-attempt");
    const attempt: PaymentAttempt = {
      identityHmac,
      intentId: row.intentId,
      userId: user.id,
      attempt: row.attempt,
      pin,
      startedAt: row.attemptStartedAt,
    };
    if (row.state === "pay_opening" && !row.sessionId && !row.sessionExpiresAt) {
      const released = await releaseUnpinnedAttempt(getMembershipDatabase(), attempt);
      return released === "released" ? settled("never-reached-stripe") : left(released);
    }
    if (row.state !== "pay_open" || !row.sessionId) return left(row.state);
    const merchantProduct = await services.adapter.getMerchantProductForProductId(PRO_PRODUCT);
    const saved = merchantProduct?.merchantAccountId
      ? await findMembershipCustomer(services.db, user.id, merchantProduct.merchantAccountId)
      : null;
    if (!saved || saved.status !== 1) return left("no-saved-customer");
    const state = await closeTeamAttempt(
      services,
      attempt,
      row.sessionId,
      { userId: user.id, organizationId, customerId: saved.identifier },
      requestOrigin,
    ).catch((error: unknown) => {
      console.warn(TEAM_ATTEMPT_LEFT, { reason: "close-refused", error: safeErrorSummary(error) });
      return "refused" as const;
    });
    if (state === "refused") return afterRefusedClose(services, row.sessionId);
    // Paid, or still open: the billing check below stops a second payment.
    if (state !== "pay_expired") return left("still-open-or-payable");
    return settled("closed");
  } catch (error) {
    console.warn(TEAM_ATTEMPT_LEFT, { reason: "error", error: safeErrorSummary(error) });
    return "proceed";
  }
}

/** A paid team order is the billing check's to refuse (`billing-elsewhere`).
 * Anything else, a plan still ending or a session that can't be read, waits. */
async function afterRefusedClose(services: Services, sessionId: string) {
  const { stripe } = services.payments;
  const paid = await stripe.checkout.sessions
    .retrieve(sessionId)
    .then((session) => readSessionBilling(stripe, session))
    .then((billing) => billing?.invoices.includes("paid") === true)
    .catch(() => false);
  return paid ? ("proceed" as const) : ("pending" as const);
}

function settled(outcome: string) {
  console.warn(TEAM_ATTEMPT_SETTLED, { outcome });
  return "proceed" as const;
}

function left(reason: string) {
  console.warn(TEAM_ATTEMPT_LEFT, { reason });
  return "proceed" as const;
}
