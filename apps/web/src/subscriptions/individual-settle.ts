import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { organization } from "../db/schema";
import { safeErrorSummary } from "./alerts";
import type { getMembershipServices } from "./catalog";
import { closeIndividualCheckout, findMembershipCustomer } from "./checkout";
import { CHECKOUT_RESERVATION_FIELD, readCheckoutReservation } from "./checkout-reservation";
import { getMembershipDatabase } from "./database";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;
type Owner = { userId: string; organizationId: string };

/**
 * What a signed-in team purchase does about an old individual checkout
 * reservation on the buyer's personal organization:
 * - `proceed`: there is none, it is now cleared, or it is not an individual
 *   one (a team mirror, an older shape, anything unrecognised). Team checkout
 *   then decides as it always has, so the last of these still goes to support;
 * - `pending`: it has no session yet and is inside its two minutes;
 * - `support`: Stripe says it may still be paid or running, or Stripe could not
 *   answer. The reservation stays.
 */
export type IndividualSettlement = "proceed" | "pending" | "support";

export const INDIVIDUAL_RESERVATION_CLEARED =
  "[team] Cleared an old individual checkout reservation";
const INDIVIDUAL_RESERVATION_KEPT = "[team] Kept an old individual checkout reservation";

const fieldsSchema = z.record(z.string(), z.unknown());
// Ended for good: Stripe never bills or reactivates these.
const ENDED = new Set(["canceled", "incomplete_expired"]);
// Only a settled invoice clears the reservation. `draft`, `open` and
// `uncollectible` can all still take money, and an unknown state keeps it too.
const SETTLED = new Set(["paid", "void"]);

/** Settle the reservation from Stripe's answer, never from its age alone. Stripe
 * is read outside any transaction; the reservation is cleared under the
 * organization lock, and only if it is still the one that was checked. */
export async function settleIndividualReservation(
  services: Services,
  owner: Owner,
  now: () => Date = () => new Date(),
): Promise<IndividualSettlement> {
  const raw = (await withReservation(owner.organizationId, () => false)).value;
  if (raw === undefined) return "proceed";
  // A team mirror carries `paymentVersion`; reserving decides whether it is this buyer's.
  if (typeof raw === "object" && raw !== null && "paymentVersion" in raw) return "proceed";
  const reservation = readCheckoutReservation(raw);
  if (!reservation || reservation.version !== 2) return "proceed";
  const { token } = reservation;
  try {
    let sessionId = reservation.sessionId;
    if (!sessionId) {
      if (reservation.pendingUntil > Math.floor(now().getTime() / 1000)) return "pending";
      // The create's reply may have been lost after Stripe made the session.
      const found = await findLostSession(services, owner.userId, token);
      if (found === "unknown") return kept("unreadable-history");
      sessionId = found ?? undefined;
    }
    const outcome = sessionId
      ? await sessionOutcome(services, owner, token, sessionId)
      : "no-session";
    if (outcome === "keep") return kept("may-still-bill");
    const cleared = await withReservation(owner.organizationId, (current) => {
      const still = readCheckoutReservation(current);
      return Boolean(still && still.token === token && still.sessionId === reservation.sessionId);
    });
    // Another request cleared it first: same answer.
    if (cleared.value === undefined) return "proceed";
    if (!cleared.removed) return kept("changed");
    console.warn(INDIVIDUAL_RESERVATION_CLEARED, { outcome });
    return "proceed";
  } catch (error) {
    console.warn(INDIVIDUAL_RESERVATION_KEPT, {
      reason: "stripe-error",
      error: safeErrorSummary(error),
    });
    return "support";
  }
}

function kept(reason: string): "support" {
  console.warn(INDIVIDUAL_RESERVATION_KEPT, { reason });
  return "support";
}

/** Read the reservation under the organization lock, and remove it when `remove`
 * says so. Uses the writer's existing organization statements. */
async function withReservation(organizationId: string, remove: (current: unknown) => boolean) {
  return getMembershipDatabase().transaction(async (tx) => {
    const [row] = await tx
      .select({ fields: organization.fields })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .for("update");
    const fields = fieldsSchema.safeParse(row?.fields ?? {}).data ?? {};
    const value = fields[CHECKOUT_RESERVATION_FIELD];
    if (!row || value === undefined || !remove(value)) return { value, removed: false };
    const { [CHECKOUT_RESERVATION_FIELD]: _removed, ...rest } = fields;
    await tx.update(organization).set({ fields: rest }).where(eq(organization.id, organizationId));
    return { value, removed: true };
  });
}

/**
 * The session this reservation's create made, if its reply was lost: listed
 * from the buyer's one saved customer. A create needs that saved customer, so
 * with none there is no session. A partial or ambiguous list proves nothing.
 */
async function findLostSession(services: Services, userId: string, token: string) {
  const merchantProduct = await services.adapter.getMerchantProductForProductId(PRO_PRODUCT);
  if (!merchantProduct?.merchantAccountId) return "unknown";
  const saved = await findMembershipCustomer(
    services.db,
    userId,
    merchantProduct.merchantAccountId,
  );
  if (!saved) return null;
  const page = await services.payments.stripe.checkout.sessions.list({
    customer: saved.identifier,
    limit: 100,
  });
  if (page.has_more) return "unknown";
  const matches = page.data.filter(
    (session) => session.metadata?.["egghead_checkout_id"] === token,
  );
  if (matches.length > 1) return "unknown";
  return matches[0]?.id ?? null;
}

/** `ended` when nothing about this session can still take money or run a plan. */
async function sessionOutcome(services: Services, owner: Owner, token: string, sessionId: string) {
  const { stripe } = services.payments;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (
    session.id !== sessionId ||
    session.metadata?.["userId"] !== owner.userId ||
    session.metadata["organizationId"] !== owner.organizationId ||
    session.metadata["egghead_checkout_id"] !== token
  )
    return "keep";
  let status = session.status;
  if (status === "open") {
    // Same close and ownership checks as a new individual checkout uses.
    status = await closeIndividualCheckout(services.payments, {
      ...owner,
      attempt: token,
      sessionId,
    });
    // Builder closes only an open session with no subscription, so nothing else to read.
    return status === "expired" ? "closed" : "keep";
  }
  if (status !== "expired" && status !== "complete") return "keep";
  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  if (!subscriptionId) return status === "expired" ? "expired" : "keep";
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (!ENDED.has(subscription.status)) return "keep";
  const invoiceId =
    typeof subscription.latest_invoice === "string"
      ? subscription.latest_invoice
      : subscription.latest_invoice?.id;
  if (invoiceId) {
    const invoice = await stripe.invoices.retrieve(invoiceId);
    if (invoice.status === null || !SETTLED.has(invoice.status)) return "keep";
  }
  return "ended";
}
