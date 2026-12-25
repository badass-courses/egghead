import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { organization } from "../db/schema";
import { checkoutSupportReference, logFingerprint, safeErrorSummary } from "./alerts";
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
export const INDIVIDUAL_RESERVATION_KEPT = "[team] Kept an old individual checkout reservation";

const fieldsSchema = z.record(z.string(), z.unknown());
// Ended for good: Stripe never bills or reactivates these.
const ENDED = new Set(["canceled", "incomplete_expired"]);
// Only a settled invoice clears the reservation. `draft`, `open` and
// `uncollectible` can all still take money, and an unknown state keeps it too.
const SETTLED = new Set(["paid", "void"]);
// A plan in one of these is waiting on a payment; any other live plan is running.
const AWAITING_PAYMENT = new Set(["incomplete", "past_due", "unpaid"]);

/**
 * Why a reservation was kept, so the log says who acts:
 * - `plan-running`: a normal running (or just paid) plan; the buyer is a member;
 * - `unpaid-invoice`: Stripe can still take a payment; support chases it;
 * - `not-this-reservation`: the session belongs to someone else's reservation, a bug;
 * - `unknown-state`: a session state this code does not know;
 * - `declined-open`: a card was tried on the open session and the close failed,
 *   so its plan may still take money. Builder refused it, or the call never got
 *   an answer (a network failure), so builder's own line may be missing. A
 *   retry settles it only once Stripe has ended the plan and voided the invoice.
 *   If the close did land, the retry finds the session `expired`, reads the plan
 *   itself and logs `unpaid-invoice` while the plan is still `incomplete`;
 * - `no-merchant-account`: the Pro product has no merchant account, so a lost
 *   session can't be looked up. A configuration fault;
 * - `unreadable-history`, `changed`, and `stripe-error` or `close-error` for
 *   whichever step failed;
 * - `unexpected-error`: anything else, a database read or write or a bug.
 */
type KeepReason =
  | "plan-running"
  | "unpaid-invoice"
  | "not-this-reservation"
  | "unknown-state"
  | "declined-open"
  | "no-merchant-account"
  | "unreadable-history"
  | "changed"
  | "stripe-error"
  | "close-error"
  | "unexpected-error";

/** A failure inside one named step, so it is not blamed on another. */
class StepError extends Error {
  constructor(
    readonly step: "stripe-error" | "close-error" | "declined-open",
    cause: unknown,
  ) {
    super(step, { cause });
  }
}

async function inStep<T>(name: StepError["step"], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new StepError(name, error);
  }
}

/** Settle the reservation from Stripe's answer, never from its age alone. Stripe
 * is read outside any transaction; the reservation is cleared under the
 * organization lock, and only if it is still the one that was checked. */
export async function settleIndividualReservation(
  services: Services,
  owner: Owner,
  now: () => Date = () => new Date(),
): Promise<IndividualSettlement> {
  let raw: unknown;
  try {
    raw = (await withReservation(owner.organizationId, () => false)).value;
  } catch (error) {
    // Nothing read yet, so nothing to name.
    console.warn(INDIVIDUAL_RESERVATION_KEPT, {
      reason: "unexpected-error" satisfies KeepReason,
      error: safeErrorSummary(error),
    });
    return "support";
  }
  if (raw === undefined) return "proceed";
  // A team mirror carries `paymentVersion`; reserving decides whether it is this buyer's.
  if (typeof raw === "object" && raw !== null && "paymentVersion" in raw) return "proceed";
  const reservation = readCheckoutReservation(raw);
  if (!reservation || reservation.version !== 2) return "proceed";
  const { token } = reservation;
  let sessionId = reservation.sessionId;
  // Lets support find the checkout without naming the buyer: the session's own
  // support reference, or the fingerprint individual checkout already logs.
  const kept = (reason: KeepReason, error?: unknown): "support" => {
    console.warn(INDIVIDUAL_RESERVATION_KEPT, {
      reason,
      ...(sessionId
        ? { reference: checkoutSupportReference(sessionId) }
        : { reservationFingerprint: logFingerprint(token) }),
      ...(error === undefined ? {} : { error: safeErrorSummary(error) }),
    });
    return "support";
  };
  try {
    if (!sessionId) {
      if (reservation.pendingUntil > Math.floor(now().getTime() / 1000)) return "pending";
      // The create's reply may have been lost after Stripe made the session.
      const found = await findLostSession(services, owner.userId, token);
      if (found === "unknown") return kept("unreadable-history");
      if (found === "no-merchant-account") return kept(found);
      sessionId = found ?? undefined;
    }
    const outcome = sessionId
      ? await sessionOutcome(services, owner, token, sessionId)
      : "no-session";
    if (typeof outcome === "object") return kept(outcome.keep);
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
    // Anything outside a Stripe read or the close: a database read or write, or a bug.
    return error instanceof StepError
      ? kept(error.step, error.cause)
      : kept("unexpected-error", error);
  }
}

/** Read the reservation under the organization lock, and remove it when `remove`
 * says so. Uses the writer's existing organization statements. */
export async function withReservation(
  organizationId: string,
  remove: (current: unknown) => boolean,
) {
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
  if (!merchantProduct?.merchantAccountId) return "no-merchant-account";
  const saved = await findMembershipCustomer(
    services.db,
    userId,
    merchantProduct.merchantAccountId,
  );
  if (!saved) return null;
  const page = await inStep("stripe-error", () =>
    services.payments.stripe.checkout.sessions.list({ customer: saved.identifier, limit: 100 }),
  );
  if (page.has_more) return "unknown";
  const matches = page.data.filter(
    (session) => session.metadata?.["egghead_checkout_id"] === token,
  );
  if (matches.length > 1) return "unknown";
  return matches[0]?.id ?? null;
}

/** `ended` when nothing about this session can still take money or run a plan;
 * otherwise why it is kept. */
async function sessionOutcome(
  services: Services,
  owner: Owner,
  token: string,
  sessionId: string,
): Promise<"closed" | "expired" | "ended" | { keep: KeepReason }> {
  const { stripe } = services.payments;
  const session = await inStep("stripe-error", () => stripe.checkout.sessions.retrieve(sessionId));
  if (
    session.id !== sessionId ||
    session.metadata?.["userId"] !== owner.userId ||
    session.metadata["organizationId"] !== owner.organizationId ||
    session.metadata["egghead_checkout_id"] !== token
  )
    return { keep: "not-this-reservation" };
  if (session.status === "open") {
    // Same close and ownership checks as a new individual checkout uses.
    const tried = Boolean(session.subscription);
    const status = await closeIndividualCheckout(services.payments, {
      ...owner,
      attempt: token,
      sessionId,
    }).catch((error: unknown) => {
      // A declined card's plan can outlive a refused close; see `declined-open`.
      throw new StepError(tried ? "declined-open" : "close-error", error);
    });
    // Builder answers `expired` only once nothing of the session can be paid, a
    // declined card's plan included, so nothing else to read. `complete` means
    // it was paid just before the close.
    switch (status) {
      case "expired":
        return "closed";
      case "complete":
        return { keep: "plan-running" };
      default:
        status satisfies never;
        return { keep: "unknown-state" };
    }
  }
  if (session.status !== "expired" && session.status !== "complete")
    return { keep: "unknown-state" };
  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  if (!subscriptionId) return session.status === "expired" ? "expired" : { keep: "unknown-state" };
  const subscription = await inStep("stripe-error", () =>
    stripe.subscriptions.retrieve(subscriptionId),
  );
  if (!ENDED.has(subscription.status))
    return { keep: AWAITING_PAYMENT.has(subscription.status) ? "unpaid-invoice" : "plan-running" };
  const invoiceId =
    typeof subscription.latest_invoice === "string"
      ? subscription.latest_invoice
      : subscription.latest_invoice?.id;
  if (invoiceId) {
    const invoice = await inStep("stripe-error", () => stripe.invoices.retrieve(invoiceId));
    if (invoice.status === null || !SETTLED.has(invoice.status)) return { keep: "unpaid-invoice" };
  }
  return "ended";
}
