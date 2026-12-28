import { isDeepStrictEqual } from "node:util";
import { hasTeamMark, type VerifiedTeam } from "./team-fulfillment";
import { guestCustomerIntent } from "@egghead/core/own-plan";
import { type CheckoutHoldCause, reportCheckoutHeld } from "./checkout-refusal-log";
import { checkoutBilling, runtimeLapsedReturnerReaders } from "./lapsed-returner";
import { customersReached, uncoveredBillingOverlap } from "./pilot";
import { SignupRouteReadFailed } from "../signup/signup-route";
import { LAPSED_RETURNER_MARK } from "@egghead/core/membership-offer";
import { hasImportedSubscriptionAccess } from "./status";
import { getMembershipServices } from "./catalog";
import { hasCheckoutReceipt } from "./checkout-receipts";
import { matchesProPurchase } from "./pro-fulfillment";
import { PRO_PRODUCT } from "./public-offer";
import { productionWriterRequested } from "./production";
import { createHash } from "node:crypto";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getMembershipDatabase } from "./database";
import {
  merchantAccount,
  merchantCustomer,
  merchantPrice,
  merchantProduct,
  merchantSession,
  merchantSubscription,
  organization,
  organizationMemberships,
  users,
} from "../db/schema";
import { SubscriptionDataError } from "./alerts";
import { persistCheckoutSubscription } from "./checkout-row";
import type { SubscriptionSnapshot } from "./lifecycle";
import { assertMembershipWritesAllowed } from "./write-policy";

const id = z.string().min(1).max(191);
const reference = z.union([id, z.object({ id }).transform((value) => value.id)]);
const buyer = z.object({
  egghead_owner: z.literal("cb"),
  egghead_discount: z.string().optional(),
  userId: id,
  organizationId: id,
  productId: id,
  priceId: id,
  egghead_team: z.never().optional(),
  orderKey: z.never().optional(),
  bulk: z.string().optional(),
  [LAPSED_RETURNER_MARK]: z.literal("1").optional(),
});
const expandedSession = z.object({
  id,
  invoice: z.unknown().optional(),
  status: z.literal("complete"),
  mode: z.literal("subscription"),
  payment_status: z.enum(["paid", "no_payment_required"]),
  livemode: z.boolean(),
  customer: reference,
  client_reference_id: id,
  metadata: buyer,
  subscription: z.object({
    id,
    customer: reference,
    metadata: buyer,
    items: z.object({
      data: z.tuple([z.object({ price: z.object({ id, product: reference }) })]),
    }),
  }),
});
export type CheckoutReferences = {
  id: string;
  customer: string;
  subscription: string;
  metadata?: Record<string, string>;
  amount_total?: number;
  amount_subtotal?: number;
  status?: string;
  payment_status?: string;
  currency?: string;
  livemode: boolean;
};

function billingReview(sessionId: string, cause: CheckoutHoldCause): never {
  reportCheckoutHeld(sessionId, cause);
  throw new SubscriptionDataError("checkout-billing-overlap", "Checkout needs billing review");
}

function holdBuyer(): never {
  throw new SubscriptionDataError("checkout-buyer-unverified", "Checkout needs buyer review");
}

export async function expandDiscountInvoice(expanded: unknown, live: boolean) {
  // Only discounted sessions need an extra read. Always verify the original
  // invoice, even when a later renewal has already replaced latest_invoice.
  const parsed = z
    .object({
      metadata: z.object({ egghead_discount: z.string() }),
      invoice: id,
    })
    .safeParse(expanded);
  if (!parsed.success) return expanded;
  const services = getMembershipServices();
  if (!services || services.configuration.live !== live) holdBuyer();
  const invoice = await services.payments.stripe.invoices.retrieve(parsed.data.invoice, {
    expand: ["discounts"],
  });
  if (invoice.id !== parsed.data.invoice) holdBuyer();
  return { ...z.looseObject({}).parse(expanded), invoice };
}

function collision(): never {
  throw new SubscriptionDataError("subscription-identity-collision", "Conflicting checkout rows");
}

/** Checkout already bound the signed-in account and Stripe customer before payment.
 * Never recreate either one or match by email during delivery. Keep the expanded
 * Stripe response out of step results and read the item price on new Stripe versions.
 */
export async function fulfillMembershipCheckout(
  signed: CheckoutReferences,
  snapshot: SubscriptionSnapshot,
  expanded: unknown,
) {
  assertMembershipWritesAllowed();
  const parsed = expandedSession.safeParse(expanded);
  if (!parsed.success) holdBuyer();
  const session = parsed.data;
  if (
    signed.metadata?.["egghead_team_evidence"] ||
    hasTeamMark(session.metadata) ||
    hasTeamMark(session.subscription.metadata)
  )
    holdBuyer();
  const { userId, organizationId, productId, priceId } = session.metadata;
  const stripeSub = session.subscription;
  if (
    session.id !== signed.id ||
    session.livemode !== signed.livemode ||
    session.customer !== signed.customer ||
    stripeSub.customer !== signed.customer ||
    stripeSub.id !== signed.subscription ||
    snapshot.stripeSubscriptionId !== signed.subscription ||
    snapshot.stripeCustomerId !== signed.customer ||
    session.client_reference_id !== userId ||
    stripeSub.metadata.userId !== userId ||
    stripeSub.metadata.organizationId !== organizationId ||
    stripeSub.metadata.productId !== productId ||
    stripeSub.metadata.priceId !== priceId
  )
    holdBuyer();

  const purchase = await expandDiscountInvoice(expanded, signed.livemode);
  if (
    (productionWriterRequested() || productId === PRO_PRODUCT) &&
    (signed.livemode !== productionWriterRequested() ||
      !matchesProPurchase(purchase, signed.livemode, snapshot.seats))
  ) {
    if (session.metadata.egghead_discount !== undefined)
      throw new SubscriptionDataError("checkout-offer-mismatch", "Checkout needs offer review");
    holdBuyer();
  }

  // Recheck the gap between opening Stripe and the payment completing.
  // Never hold a SQL lock during the external reads. An announced replay
  // still validates the original payment, without treating later history
  // as another purchase at checkout time.
  if (signed.livemode && !(await hasCheckoutReceipt("announcement", signed.id))) {
    const services = getMembershipServices();
    const payer = z
      .object({
        customer: z.object({ email: z.email(), metadata: z.record(z.string(), z.string()) }),
      })
      .safeParse(expanded);
    if (!services?.configuration.live || !payer.success) holdBuyer();
    // The membership writer allows no plain read of a user by id, only its
    // reviewed locking read (PR 230 r8). Outside a transaction it runs in
    // autocommit, so its lock ends with the statement and none is held across
    // the Stripe reads below.
    const [account] = await getMembershipDatabase()
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
      .for("update");
    if (!account) holdBuyer();
    const stripe = services.payments.stripe;
    // Their own ended plan is no other billing. The rows below prove the owner.
    const signupIntentId = guestCustomerIntent(payer.data.customer.metadata) ?? undefined;
    const read = {
      customerId: signed.customer,
      paidSubscriptionId: signed.subscription,
      owner: { userId, signupIntentId },
    };
    // Billing is read under both addresses (PR 230 r4): the account's own,
    // which the start checked, and the paying Stripe customer's, where an
    // older plan may still be filed. Any difference in spelling counts, case
    // included: Stripe's customer list is case-sensitive, and search finds
    // other spellings only once indexed. Routing reads the account's address
    // only, so a drifted Stripe email can't refuse a lapsed buyer.
    const payerEmail = payer.data.customer.email;
    const drifted = payerEmail !== account.email;
    const stamped = session.metadata[LAPSED_RETURNER_MARK] === "1";
    // The account's customers are listed once, so its check and the payer's
    // exclusion see the same set (PR 230 r6). An incomplete listing refuses.
    // Outside the try: it reads Stripe only, and a Stripe error retries.
    const reached = drifted ? await customersReached(stripe, account.email) : undefined;
    if (reached === null) billingReview(signed.id, "too-many-customers");
    let held: CheckoutHoldCause | null = null;
    try {
      // If either read rejects, the first rejection wins: a Stripe error
      // retries the step, and the retry reads both again, so it converges.
      const [own, uncovered] = await Promise.all([
        // The start's check again, routing included: Rails can come back
        // alive, or a suppression row appear, between the start and payment.
        // A stamped start routes again even if its old customers no longer
        // show.
        checkoutBilling(
          stripe,
          account.email,
          { kind: "signed-in", userId },
          { ...read, readers: runtimeLapsedReturnerReaders, stamped, reached },
        ),
        // Only customers the account's read didn't judge: a Rails customer
        // both spellings reach is judged once, by the routed check.
        reached
          ? uncoveredBillingOverlap(stripe, payerEmail, new Set([...reached, signed.customer]))
          : false,
      ]);
      if (typeof own === "object") held = own.refused;
      // An ended history the start didn't stamp appeared between the start
      // and payment: that start never routed it, so hold it, as main did.
      else if (own === "lapsed" && !stamped) held = "ended-since-start";
      else if (uncovered) held = "payer-address";
    } catch (error) {
      // A routing read that fails can't clear a paid buyer: hold for the
      // desk, as for any overlap. Stripe read errors still retry.
      if (error instanceof SignupRouteReadFailed) billingReview(signed.id, "old-site-unread");
      throw error;
    }
    if (held) billingReview(signed.id, held);
    if (await hasImportedSubscriptionAccess(userId)) billingReview(signed.id, "imported-access");
  }
  const price = stripeSub.items.data[0].price;
  return getMembershipDatabase().transaction((tx) =>
    storeMembershipCheckoutRows(tx, {
      signed,
      snapshot,
      sessionId: session.id,
      stripeSubscriptionId: stripeSub.id,
      price,
      userId,
      organizationId,
      productId,
      priceId,
    }),
  );
}

type MembershipTransaction = Parameters<
  Parameters<ReturnType<typeof getMembershipDatabase>["transaction"]>[0]
>[0];

/** The checkout rows for a verified buyer, inside the caller's transaction:
 * the customer and buyer locks, offer check, session, merchant subscription
 * and the subscription row. Shared by signed-in and native signup delivery.
 */
export async function storeMembershipCheckoutRows(
  tx: MembershipTransaction,
  input: {
    signed: CheckoutReferences;
    snapshot: SubscriptionSnapshot;
    sessionId: string;
    stripeSubscriptionId: string;
    price: { id: string; product: string };
    userId: string;
    organizationId: string;
    productId: string;
    priceId: string;
    team?: { receipt: VerifiedTeam["receipt"]; replay: boolean };
  },
) {
  const { signed, snapshot, price, userId, organizationId, productId, priceId } = input;
  const session = { id: input.sessionId };
  const stripeSub = { id: input.stripeSubscriptionId };
  // This row exists before we redirect to Stripe. It serializes competing
  // deliveries even though the session and subscription references are not unique.
  const [customer, duplicateCustomer] = await tx
    .select()
    .from(merchantCustomer)
    .where(eq(merchantCustomer.identifier, signed.customer))
    .for("update");
  if (input.team && (duplicateCustomer || customer?.identifier !== signed.customer)) collision();
  if (!customer || customer.userId !== userId || customer.status !== 1) holdBuyer();
  const [user] = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .innerJoin(organizationMemberships, eq(organizationMemberships.userId, users.id))
    .innerJoin(organization, eq(organization.id, organizationMemberships.organizationId))
    .where(
      and(
        eq(users.id, userId),
        eq(organization.id, organizationId),
        eq(organization.name, `egghead-personal:${userId}`),
      ),
    )
    .limit(1)
    .for("update");
  if (
    !user ||
    (input.team && user.id !== userId) ||
    isErasureSentinelUser(user) ||
    (await runtimeSuppressionCheck("access", tx)(user.email))
  )
    holdBuyer();

  const offer = tx
    .select({
      id: merchantProduct.id,
      product: merchantProduct.identifier,
      providerPrice: merchantPrice.identifier,
      localPrice: merchantPrice.priceId,
      priceStatus: merchantPrice.status,
    })
    .from(merchantProduct)
    .innerJoin(merchantAccount, eq(merchantAccount.id, merchantProduct.merchantAccountId))
    .innerJoin(merchantPrice, eq(merchantPrice.merchantProductId, merchantProduct.id))
    .where(
      and(
        eq(merchantAccount.id, customer.merchantAccountId),
        eq(merchantAccount.status, 1),
        eq(merchantProduct.status, 1),
        eq(merchantProduct.productId, productId),
        eq(merchantProduct.identifier, price.product),
        eq(merchantPrice.merchantAccountId, customer.merchantAccountId),
        eq(merchantPrice.priceId, priceId),
        eq(merchantPrice.identifier, price.id),
      ),
    )
    .limit(2);
  const [product, duplicateOffer] = await (input.team ? offer.for("update") : offer);
  if (input.team && duplicateOffer) collision();
  if (
    !product ||
    (input.team &&
      (product.product !== price.product ||
        product.providerPrice !== price.id ||
        product.localPrice !== priceId ||
        (!input.team.replay && product.priceStatus !== 1)))
  )
    throw new SubscriptionDataError("checkout-offer-mismatch", "Checkout needs offer review");

  const sessions = tx
    .select()
    .from(merchantSession)
    .where(eq(merchantSession.identifier, session.id))
    .limit(2);
  const [stored, duplicateSession] = await (input.team ? sessions.for("update") : sessions);
  if (
    duplicateSession ||
    (input.team &&
      (input.team.replay !== Boolean(stored) || (stored && stored.identifier !== session.id))) ||
    (stored &&
      (stored.organizationId !== organizationId ||
        stored.merchantAccountId !== customer.merchantAccountId))
  )
    collision();
  if (!stored)
    await tx.insert(merchantSession).values({
      id: `ms_${createHash("sha256").update(session.id).digest("hex")}`,
      identifier: session.id,
      merchantAccountId: customer.merchantAccountId,
      organizationId,
    });

  const merchants = tx
    .select()
    .from(merchantSubscription)
    .where(eq(merchantSubscription.identifier, stripeSub.id))
    .limit(2);
  const [merchant, duplicate] = await (input.team ? merchants.for("update") : merchants);
  if (
    duplicate ||
    (input.team &&
      (input.team.replay !== Boolean(merchant) ||
        (merchant && merchant.identifier !== stripeSub.id))) ||
    (merchant &&
      (merchant.merchantCustomerId !== customer.id ||
        merchant.merchantProductId !== product.id ||
        merchant.merchantAccountId !== customer.merchantAccountId))
  )
    collision();
  const merchantSubscriptionId =
    merchant?.id ?? `cb_ms_${createHash("sha256").update(stripeSub.id).digest("hex")}`;
  if (!merchant)
    await tx.insert(merchantSubscription).values({
      id: merchantSubscriptionId,
      identifier: stripeSub.id,
      merchantAccountId: customer.merchantAccountId,
      merchantCustomerId: customer.id,
      merchantProductId: product.id,
    });
  // A cached pre-insert read cannot authorize invitations or access. Publish
  // the buyer and roster first, then reconcile a fresh read against this row.
  const row = await persistCheckoutSubscription(
    {
      merchantSubscriptionId,
      organizationId,
      productId,
      buyerId: userId,
      ...(input.team ? { teamCheckout: input.team.receipt } : {}),
      snapshot: { ...snapshot, status: "incomplete", currentPeriodEnd: null },
    },
    { transaction: (work) => work(tx) },
  );
  const owner = z.object({ ownerId: id.optional() }).safeParse(row.fields);
  if (
    (input.team &&
      (!isDeepStrictEqual(row.fields?.["teamCheckout"], input.team.receipt) ||
        row.fields?.["membershipKind"] !== "team" ||
        row.fields["ownerId"] !== userId ||
        "handover" in row.fields)) ||
    row.organizationId !== organizationId ||
    row.productId !== productId ||
    (owner.success && owner.data.ownerId && owner.data.ownerId !== userId)
  )
    collision();
  return { subscriptionId: row.id, userId };
}
