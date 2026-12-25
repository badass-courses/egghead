import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { isSessionSettled, readSessionBilling } from "@egghead/core/session-billing";
import { z } from "zod";
import {
  guestTeamAttemptForLink,
  refundClosedAttempt,
  reopenGuestOffer,
  type GuestTeamAttempt,
} from "../signup/native-signup-intent-store";
import { signupIdentityHmac } from "../signup/native-signup-runtime";
import { checkoutSupportReference, reportSubscriptionAlert, safeErrorSummary } from "./alerts";
import type { getMembershipServices } from "./catalog";
import { findMembershipCustomer } from "./checkout";
import { getMembershipDatabase } from "./database";
import { withReservation } from "./individual-settle";
import { readPaymentPin, type PaymentAttempt } from "./team-attempt";
import { lockIdentity, personalOrgId, releaseUnpinnedAttempt } from "./team-attempt-store";
import { closeTeamAttempt, TeamExpiryRecordError } from "./team-checkout";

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
 * answers a close only once that plan has ended and its invoice is void, and
 * expireBuilderTeamCheckout then reads the session and its billing again with
 * web's own key and requires the same. A close builder refuses, for a plan still ending or any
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
  try {
    // Inside the try: an unreadable reservation leaves the checks below to answer.
    const held = mirror.safeParse((await withReservation(organizationId, () => false)).value);
    if (!held.success) return "proceed";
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
      console.warn(TEAM_ATTEMPT_LEFT, {
        reason: closeFailure(error),
        error: safeErrorSummary(error),
      });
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
  return (await sessionShowsPaid(services, sessionId))
    ? ("proceed" as const)
    : ("pending" as const);
}

/** The team session completed, or shows a paid invoice. False when it can't be read. */
async function sessionShowsPaid(services: Services, sessionId: string) {
  const { stripe } = services.payments;
  return stripe.checkout.sessions
    .retrieve(sessionId)
    .then(
      async (session) =>
        session.status === "complete" ||
        (await readSessionBilling(stripe, session))?.invoices.includes("paid") === true,
    )
    .catch(() => false);
}

/** `close-refused`: builder or web's own check refused the close.
 * `close-failed`: the session closed, but recording its expiry failed. */
const closeFailure = (error: unknown) =>
  error instanceof TeamExpiryRecordError ? "close-failed" : "close-refused";

/**
 * Before a signed-out individual click claims its link, settle that buyer's own
 * team attempt, as settleTeamMirror does for a signed-in buyer. Only the holder
 * of a valid, unused link gets past `guestTeamAttemptForLink`, and nothing here
 * spends the link:
 * - `proceed`: nothing to settle, or the team session is closed and nothing of
 *   it can be paid. The offer the link holds is given back first, and the claim
 *   then starts a fresh individual attempt;
 * - `pending`: a team create may still be in flight, builder refused the close,
 *   a closed session's plan is still ending, or anything failed. A retry of the
 *   same link works, even after the expiry webhook has recorded the close;
 * - `paid`: a team payment arrived, before or during the close. No checkout.
 *   On a row already recorded as closed, that raises `guest-team-expired-paid`,
 *   unless the refund tool closed this exact attempt: that goes through.
 * Two clicks at once both ask builder to close the same session, which is
 * idempotent. Only one claim spends the link, so at most one checkout opens.
 */
export async function settleGuestTeamAttempt(
  services: Services,
  linkToken: unknown,
  now: Date,
): Promise<"proceed" | "pending" | "paid"> {
  const db = getMembershipDatabase();
  try {
    const found = await guestTeamAttemptForLink(db, { linkToken, now });
    if (found.kind === "none") return "proceed";
    if (found.kind === "held") return guestLeft("paid", "team-payment-held");
    if (found.kind === "opening") return guestLeft("pending", "team-create-in-flight");
    // The same intent, attempt and session as the link read found, or wait.
    const { row, refunded } = await db.transaction(async (tx) => {
      const locked = await lockIdentity(tx, found.identityHmac);
      return {
        row: locked,
        refunded:
          locked !== undefined &&
          found.kind === "expired" &&
          (await refundClosedAttempt(tx, locked)),
      };
    });
    if (
      !row ||
      row.userId !== null ||
      row.intentId !== found.intentId ||
      row.attempt !== found.attempt ||
      row.sessionId !== found.sessionId ||
      row.state !== (found.kind === "open" ? "pay_open" : "pay_expired")
    )
      return guestLeft("pending", "changed");
    if (found.kind === "expired") {
      // Closed by the refund tool, which proved every payment was returned. Its
      // session stays complete, so Stripe isn't asked again.
      if (refunded) return giveOfferBack(services, found, linkToken, now, "refund-closed");
      // Closed already, by an earlier click or the team page, each only once
      // the session had settled: only a settled session lets the link through.
      const billing = await expiredSessionBilling(services, found.sessionId);
      if (billing === "paid") {
        // Recorded as closed, yet paid, with no refund close for this attempt:
        // a bug. The buyer is told they don't need to pay; a person looks.
        reportSubscriptionAlert(GUEST_TEAM_EXPIRED_PAID, {
          reference: checkoutSupportReference(found.sessionId),
        });
        return "paid";
      }
      if (billing !== "settled") return guestLeft("pending", billing);
      return giveOfferBack(services, found, linkToken, now, "already-closed");
    }
    if (!row.attemptOrder || !found.email) return guestLeft("pending", "changed");
    const attempt: PaymentAttempt = {
      identityHmac: found.identityHmac,
      intentId: row.intentId,
      userId: null,
      attempt: row.attempt,
      pin: readPaymentPin(row.attemptOrder),
      startedAt: row.attemptStartedAt,
    };
    const state = await closeTeamAttempt(
      services,
      attempt,
      found.sessionId,
      { email: found.email },
      null,
    ).catch((error: unknown) => {
      console.warn(GUEST_TEAM_ATTEMPT_LEFT, {
        reason: closeFailure(error),
        error: safeErrorSummary(error),
      });
      return "refused" as const;
    });
    // Builder and web's own read both found it closed and settled.
    if (state === "pay_expired") return giveOfferBack(services, found, linkToken, now, "closed");
    if (await sessionShowsPaid(services, found.sessionId)) return guestLeft("paid", "paid");
    return state === "refused" ? "pending" : guestLeft("pending", "still-open");
  } catch (error) {
    console.warn(GUEST_TEAM_ATTEMPT_LEFT, { reason: "error", error: safeErrorSummary(error) });
    return "pending";
  }
}

/** A closed team session, read fresh: `settled` once nothing of it can be paid. */
async function expiredSessionBilling(services: Services, sessionId: string) {
  const { stripe } = services.payments;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.id !== sessionId) return "unreadable" as const;
  if (session.status === "complete") return "paid" as const;
  if (session.status !== "expired") return "session-open" as const;
  const billing = await readSessionBilling(stripe, session);
  if (isSessionSettled(billing)) return "settled" as const;
  return billing?.invoices.includes("paid") ? ("paid" as const) : ("plan-ending" as const);
}

/** Give the link holder's offer back, then let the claim decide. Without an
 * address to restore (the row's is cleared, and the team customer's doesn't
 * match this identity), the claim refuses the link and the buyer confirms
 * their email again: issue then sends a link that works.
 */
async function giveOfferBack(
  services: Services,
  found: GuestTeamAttempt,
  linkToken: unknown,
  now: Date,
  outcome: "closed" | "already-closed" | "refund-closed",
) {
  const email = found.email ?? (await teamCustomerEmail(services, found));
  const reopened =
    email !== null &&
    (await reopenGuestOffer(getMembershipDatabase(), {
      linkToken,
      identityHmac: found.identityHmac,
      intentId: found.intentId,
      attempt: found.attempt,
      email,
      now,
    }));
  console.warn(GUEST_TEAM_ATTEMPT_SETTLED, { outcome, reopened });
  return "proceed" as const;
}

/** The team session's customer's address, only if it is this identity's:
 * builder made that customer with the buyer's own email. */
async function teamCustomerEmail(services: Services, found: GuestTeamAttempt) {
  const { stripe } = services.payments;
  const session = await stripe.checkout.sessions.retrieve(found.sessionId);
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (!customerId) return null;
  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted || !customer.email) return null;
  const email = normalizeSuppressionEmail(customer.email);
  return (await signupIdentityHmac(email)) === found.identityHmac ? email : null;
}

export const GUEST_TEAM_ATTEMPT_SETTLED = "[signup] Cleared an abandoned team checkout";
export const GUEST_TEAM_EXPIRED_PAID = "guest-team-expired-paid";
export const GUEST_TEAM_ATTEMPT_LEFT = "[signup] Kept a team checkout attempt";

function guestLeft<T extends "pending" | "paid">(result: T, reason: string) {
  console.warn(GUEST_TEAM_ATTEMPT_LEFT, { reason });
  return result;
}

function settled(outcome: string) {
  console.warn(TEAM_ATTEMPT_SETTLED, { outcome });
  return "proceed" as const;
}

function left(reason: string) {
  console.warn(TEAM_ATTEMPT_LEFT, { reason });
  return "proceed" as const;
}
