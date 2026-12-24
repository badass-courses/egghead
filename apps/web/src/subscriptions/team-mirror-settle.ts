import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { z } from "zod";
import { signupIdentityHmac } from "../signup/native-signup-runtime";
import { safeErrorSummary } from "./alerts";
import type { getMembershipServices } from "./catalog";
import { findMembershipCustomer } from "./checkout";
import { getMembershipDatabase } from "./database";
import { withReservation } from "./individual-settle";
import { readPaymentPin, type PaymentAttempt } from "./team-attempt";
import { lockIdentity, releaseUnpinnedAttempt } from "./team-attempt-store";
import { closeTeamAttempt } from "./team-checkout";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;

export const TEAM_ATTEMPT_SETTLED = "[individual] Cleared an abandoned team checkout";
const TEAM_ATTEMPT_LEFT = "[individual] Kept a team checkout attempt";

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
 *   another checkout is pending, as it did before.
 * Returns whether the mirror was cleared.
 */
export async function settleTeamMirror(
  services: Services,
  user: { id: string; email: string },
  organizationId: string,
  requestOrigin: string | null,
): Promise<boolean> {
  const held = mirror.safeParse((await withReservation(organizationId, () => false)).value);
  if (!held.success) return false;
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
    );
    return state === "pay_expired" ? settled("closed") : left("still-open-or-payable");
  } catch (error) {
    console.warn(TEAM_ATTEMPT_LEFT, { reason: "error", error: safeErrorSummary(error) });
    return false;
  }
}

function settled(outcome: string) {
  console.warn(TEAM_ATTEMPT_SETTLED, { outcome });
  return true;
}

function left(reason: string) {
  console.warn(TEAM_ATTEMPT_LEFT, { reason });
  return false;
}
