import { matchesDiscountPayment } from "@egghead/discounts/stripe";
import { discountKey, readDiscount } from "@egghead/discounts/catalog";
import { readSignupOrder } from "./native-signup-intent-store";
import { createHash, randomUUID } from "node:crypto";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { isSignupGuestCustomer, NATIVE_SIGNUP_MARK } from "@egghead/core/membership-offer";
import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { nativeSignupIntents, isPaymentState, PAYMENT_STATES } from "../db/native-signup-intents";
import { merchantCustomer, merchantPrice, merchantProduct, users } from "../db/schema";
import {
  reportSubscriptionAlert,
  checkoutSupportReference,
  SubscriptionDataError,
  type SubscriptionDataErrorCode,
} from "../subscriptions/alerts";
import { getMembershipServices } from "../subscriptions/catalog";
import { hasCheckoutReceipt } from "../subscriptions/checkout-receipts";
import {
  expandDiscountInvoice,
  storeMembershipCheckoutRows,
  type CheckoutReferences,
} from "../subscriptions/checkout-fulfillment";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import type { SubscriptionSnapshot } from "../subscriptions/lifecycle";
import { ensurePersonalOrganizationIn } from "../subscriptions/personal-organization";
import {
  checkoutBillingRefused,
  runtimeLapsedReturnerReaders,
} from "../subscriptions/lapsed-returner";
import { productionWriterRequested } from "../subscriptions/production";
import { PRO_PRODUCT, proInterval, proSeatCents } from "../subscriptions/public-offer";
import {
  getCurrentSubscriptionForUser,
  hasImportedSubscriptionAccess,
  hasUnreconciledCheckoutForUser,
} from "../subscriptions/status";
import { assertMembershipWritesAllowed } from "../subscriptions/write-policy";
import { NATIVE_SIGNUP_PARKED_RETENTION_MS } from "./native-signup-identifiers";
import { signupIdentityHmac } from "./native-signup-runtime";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
  type RailsRouteReason,
  type SignupRouteReaders,
} from "./signup-route";
import { isAsciiEmail, storedEmailIs } from "./stored-email";

type Database = ReturnType<typeof getMembershipDatabase>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const id = z.string().min(1).max(191);
const reference = z.union([id, z.object({ id }).transform((value) => value.id)]);
const intent = z.uuidv4();
const guestStamp = z
  .object({
    site: z.literal("egghead.io"),
    egghead_owner: z.literal("cb"),
    egghead_checkout: z.literal("membership-v1"),
    egghead_checkout_id: intent,
    signup: z.literal(NATIVE_SIGNUP_MARK),
    signup_intent_id: intent,
    productId: z.literal(PRO_PRODUCT),
    priceId: id,
    bulk: z.literal("false"),
    egghead_discount: z.string().optional(),
  })
  .passthrough()
  .refine(
    (tags) =>
      tags["egghead_team"] === undefined &&
      tags["orderKey"] === undefined &&
      tags["userId"] === undefined &&
      tags["organizationId"] === undefined &&
      tags["client_id"] === undefined,
  );
const guestSession = z.object({
  id,
  status: z.literal("complete"),
  mode: z.literal("subscription"),
  payment_status: z.enum(["paid", "no_payment_required"]),
  created: z.int().positive().optional(),
  total_details: z.object({ amount_discount: z.int() }).nullish(),
  invoice: z.unknown().optional(),
  livemode: z.boolean(),
  currency: z.literal("usd"),
  amount_subtotal: z.number().int().positive(),
  amount_total: z.number().int().positive(),
  payment_method_types: z.tuple([z.literal("card")]),
  client_reference_id: intent,
  customer: z.object({
    id,
    livemode: z.boolean(),
    email: z.string().min(3).max(254),
    metadata: z.record(z.string(), z.string()),
  }),
  metadata: guestStamp,
  subscription: z.object({
    id,
    livemode: z.boolean(),
    customer: reference,
    metadata: guestStamp,
    items: z.object({
      has_more: z.literal(false).optional(),
      data: z.tuple([
        z.object({
          quantity: z.literal(1),
          price: z.object({
            id,
            product: reference,
            currency: z.literal("usd"),
            livemode: z.boolean(),
            recurring: z.object({ interval: z.string(), interval_count: z.number().int() }),
          }),
        }),
      ]),
    }),
  }),
});

/** Only a session the native signup checkout marked takes the guest branch.
 * A signed-in session keeps its own strict path and can never come here.
 */
export function isNativeSignupCheckout(expanded: unknown) {
  return z
    .object({ metadata: z.object({ signup: z.literal(NATIVE_SIGNUP_MARK) }) })
    .safeParse(expanded).success;
}

function holdBuyer(): never {
  throw new SubscriptionDataError("checkout-buyer-unverified", "Checkout needs buyer review");
}

/** A paid guest who needs a person. Thrown inside the transaction so it rolls
 * back, then recorded on the intent and raised as a hold.
 */
export class SignupPark extends Error {
  constructor(
    readonly code: Extract<SubscriptionDataErrorCode, `signup-park-${string}`>,
    readonly reason: RailsRouteReason | "already_fulfilled" | "billing",
  ) {
    super("Native signup parked");
    this.name = "SignupPark";
  }
}

type VerifiedGuest = {
  readonly intentId: string;
  readonly email: string;
  readonly priceId: string;
  readonly discountKey?: string;
  readonly price: { readonly id: string; readonly product: string };
};

/** Everything about the paid session, checked before anyone is created:
 * paid amount, offer, mode, card only, owner and the intent tying the
 * session, customer and subscription together.
 */
export function verifyNativeSignupPurchase(
  signed: CheckoutReferences,
  snapshot: SubscriptionSnapshot,
  expanded: unknown,
  live: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): VerifiedGuest {
  const parsed = guestSession.safeParse(expanded);
  if (!parsed.success) holdBuyer();
  const session = parsed.data;
  const subscription = session.subscription;
  const { price } = subscription.items.data[0];
  const cadence = proInterval(price.recurring.interval, price.recurring.interval_count);
  const intentId = session.metadata.signup_intent_id;
  const email = normalizeSuppressionEmail(session.customer.email);
  if (
    // PR 172 H3: users.email folds accents, so a non-ASCII payer is held,
    // judged on Stripe's address as given, before lowercasing (U+212A -> "k").
    !isAsciiEmail(session.customer.email.trim()) ||
    !isAsciiEmail(email) ||
    !cadence ||
    signed.livemode !== live ||
    session.id !== signed.id ||
    session.livemode !== signed.livemode ||
    session.customer.id !== signed.customer ||
    subscription.customer !== signed.customer ||
    subscription.id !== signed.subscription ||
    snapshot.stripeSubscriptionId !== signed.subscription ||
    snapshot.stripeCustomerId !== signed.customer ||
    snapshot.seats !== 1 ||
    ![session.livemode, subscription.livemode, session.customer.livemode, price.livemode].every(
      (mode) => mode === live,
    ) ||
    session.client_reference_id !== intentId ||
    session.metadata.egghead_checkout_id !== intentId ||
    subscription.metadata.signup_intent_id !== intentId ||
    subscription.metadata.egghead_checkout_id !== intentId ||
    subscription.metadata.priceId !== session.metadata.priceId ||
    session.metadata.priceId !== `${PRO_PRODUCT}-${cadence}` ||
    !isSignupGuestCustomer(session.customer.metadata, intentId) ||
    session.customer.email !== email ||
    session.amount_subtotal !== proSeatCents(cadence, 1) ||
    (live &&
      (price.product !== env["EGGHEAD_PRO_PRODUCT"] ||
        price.id !== env[`EGGHEAD_PRO_${cadence.toUpperCase()}_PRICE`]))
  )
    holdBuyer();
  const guest = { intentId, email, priceId: session.metadata.priceId, price };
  const stamp = session.metadata.egghead_discount;
  if (stamp === undefined && subscription.metadata.egghead_discount === undefined) {
    if (
      session.payment_status !== "paid" ||
      session.amount_total !== session.amount_subtotal ||
      session.total_details?.amount_discount
    )
      holdBuyer();
    return guest;
  }
  const balances = z
    .object({ starting_balance: z.int(), ending_balance: z.int() })
    .safeParse(session.invoice);
  if (
    balances.success &&
    (balances.data.starting_balance > 0 || balances.data.ending_balance > 0)
  ) {
    reportSubscriptionAlert("signup-debit-balance", {
      reference: checkoutSupportReference(signed.id),
    });
    holdBuyer();
  }
  const terms =
    stamp && session.created ? readDiscount(stamp, session.created, "fulfillment") : null;
  if (
    !terms ||
    !matchesDiscountPayment(expanded, cadence, live) ||
    session.metadata["stripePriceId"] !== price.id ||
    subscription.metadata["stripePriceId"] !== price.id
  )
    throw new SubscriptionDataError("checkout-offer-mismatch", "Checkout needs offer review");
  return { ...guest, discountKey: discountKey(terms) };
}

export type NativeFulfillmentDeps = {
  readonly db: Database;
  readonly routeReaders: SignupRouteReaders;
  readonly identityHmac: (emailNormalized: string) => Promise<string>;
  readonly isSuppressed: (tx: Transaction, emailNormalized: string) => Promise<boolean>;
  /** Live only: any other egghead billing for this address. */
  readonly billingOverlap: (
    emailNormalized: string,
    customerId: string,
    subscriptionId: string,
  ) => Promise<boolean>;
  /** An existing CB user who already has a membership must not get a second.
   * Called again inside the transaction once the user row is locked, so it
   * must read committed data on its own connection, never this transaction's
   * snapshot.
   */
  readonly existingUserHasMembership: (userId: string) => Promise<boolean>;
  readonly live: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
  readonly newUserId: () => string;
};

export function runtimeNativeFulfillmentDeps(): NativeFulfillmentDeps {
  return {
    db: getMembershipDatabase(),
    routeReaders: mysqlSignupRouteReaders(getMembershipSqlClient()),
    identityHmac: signupIdentityHmac,
    isSuppressed: (tx, email) => runtimeSuppressionCheck("access", tx)(email),
    billingOverlap: async (email, customer, subscription) => {
      const services = getMembershipServices();
      if (!services || services.configuration.live !== productionWriterRequested()) holdBuyer();
      // The guest start's check again, routing included (see checkoutBillingRefused).
      return checkoutBillingRefused(
        services.payments.stripe,
        email,
        { kind: "guest" },
        {
          customerId: customer,
          paidSubscriptionId: subscription,
          readers: runtimeLapsedReturnerReaders,
        },
      );
    },
    existingUserHasMembership: async (userId) =>
      Boolean(await getCurrentSubscriptionForUser(userId)) ||
      // PR 172 H2: a signed-in checkout paid but not yet reconciled.
      (await hasUnreconciledCheckoutForUser(userId)) ||
      (await hasImportedSubscriptionAccess(userId)),
    live: productionWriterRequested(),
    env: process.env,
    now: () => new Date(),
    newUserId: () => randomUUID(),
  };
}

async function recordPark(
  deps: NativeFulfillmentDeps,
  bound: { readonly intentId: string; readonly identityHmac: string },
  sessionId: string,
  park: SignupPark,
): Promise<never> {
  // A fulfilled intent stays fulfilled: an overlap never touches the first seat.
  // Support has NATIVE_SIGNUP_PARKED_RETENTION_MS from the first park; then
  // retention clears it. A redelivered park keeps that expiry (Sol r3 pay p7).
  const now = deps.now();
  await deps.db
    .update(nativeSignupIntents)
    .set({
      state: "parked",
      expiresAt: new Date(now.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS),
      updatedAt: now,
    })
    .where(
      and(
        eq(nativeSignupIntents.intentId, bound.intentId),
        // Only the intent this buyer's address started (Sol r2 pay p5).
        eq(nativeSignupIntents.identityHmac, bound.identityHmac),
        notInArray(nativeSignupIntents.state, ["fulfilled", "parked", ...PAYMENT_STATES]),
      ),
    );
  reportSubscriptionAlert("signup-parked", {
    reason: park.reason,
    reference: checkoutSupportReference(sessionId),
  });
  throw new SubscriptionDataError(park.code, "Native signup needs support");
}

/**
 * Deliver a paid native signup: the buyer has no CB user until now.
 *
 * 1. Verify the paid session strictly (no lock held during Stripe reads).
 * 2. Re-route the identity with slice 1's reads, ungated: a paid session
 *    finishes even after the flag or sales are switched off.
 * 3. Under the intent row lock, in one transaction: create the user (fresh,
 *    or linked to its one Rails id) or attach the existing CB user, its
 *    personal organization and the guest customer row, then the same
 *    checkout rows as a signed-in purchase, and mark the intent fulfilled.
 *
 * Anything else parks: an identity that already got a seat, a Rails route,
 * an existing member. A park writes no user, organization or seat. Nothing
 * parks, or touches the intent at all, until the paid address is shown to be
 * the one that started the intent Stripe's metadata names; otherwise the
 * buyer is held for review with a receipt.
 */
export async function fulfillNativeSignupCheckout(
  signed: CheckoutReferences,
  snapshot: SubscriptionSnapshot,
  expanded: unknown,
  deps: NativeFulfillmentDeps = runtimeNativeFulfillmentDeps(),
) {
  assertMembershipWritesAllowed();
  const purchase = await expandDiscountInvoice(expanded, deps.live);
  const guest = verifyNativeSignupPurchase(signed, snapshot, purchase, deps.live, deps.env);
  const identityHmac = await deps.identityHmac(guest.email);
  const now = deps.now();
  // Sol r2 pay p5: Stripe metadata names the intent, never the identity. The
  // paid address must have started that intent before any park can write to
  // it; a missing or mismatched intent holds the buyer and changes nothing.
  const [bound] = await deps.db
    .select({
      identityHmac: nativeSignupIntents.identityHmac,
      state: nativeSignupIntents.state,
      sessionId: nativeSignupIntents.sessionId,
      userId: nativeSignupIntents.userId,
    })
    .from(nativeSignupIntents)
    .where(eq(nativeSignupIntents.intentId, guest.intentId))
    .limit(1);
  if (!bound || isPaymentState(bound.state) || bound.identityHmac !== identityHmac) holdBuyer();
  // Sol r3 pay p4: a redelivery of the session that fulfilled this intent is
  // recognised before any pre-lock check, since those would see the seat this
  // session made. The transaction re-checks it under the lock.
  const replay =
    bound.state === "fulfilled" && bound.sessionId === signed.id && bound.userId !== null;
  try {
    if (
      !replay &&
      signed.livemode &&
      !(await hasCheckoutReceipt("announcement", signed.id)) &&
      (await deps.billingOverlap(guest.email, signed.customer, signed.subscription))
    )
      throw new SignupPark("signup-park-overlap", "billing");
    const route = replay
      ? null
      : await resolvePaidSignupRoute(
          { emailNormalized: guest.email, now: now.getTime() },
          deps.routeReaders,
        );
    if (route?.kind === "rails") throw new SignupPark("signup-park-rails", route.reason);
    const [known] = route
      ? await deps.db
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(eq(users.email, guest.email))
          .limit(1)
      : [];
    // PR 172 H3: a row the collation folds onto this address is someone else.
    if (known && !storedEmailIs(known.email, guest.email)) holdBuyer();
    if (
      route?.kind === "existing_cb_account" &&
      known &&
      (await deps.existingUserHasMembership(known.id))
    )
      throw new SignupPark("signup-park-existing-billing", "billing");

    return await deps.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          identityHmac: nativeSignupIntents.identityHmac,
          attemptOrder: nativeSignupIntents.attemptOrder,
          state: nativeSignupIntents.state,
          userId: nativeSignupIntents.userId,
          sessionId: nativeSignupIntents.sessionId,
        })
        .from(nativeSignupIntents)
        .where(eq(nativeSignupIntents.intentId, guest.intentId))
        .for("update");
      if (!locked || isPaymentState(locked.state) || locked.identityHmac !== identityHmac)
        holdBuyer();
      if (locked.state === "parked")
        throw new SignupPark("signup-park-overlap", "already_fulfilled");
      const duplicate = locked.state === "fulfilled";
      if (duplicate && (locked.sessionId !== signed.id || !locked.userId))
        throw new SignupPark("signup-park-overlap", "already_fulfilled");

      const pinned = readSignupOrder(locked.attemptOrder).order;
      if (
        pinned?.discountKey !== guest.discountKey ||
        (guest.discountKey &&
          (pinned?.stripePriceId !== guest.price.id || pinned.priceId !== guest.priceId))
      )
        throw new SubscriptionDataError("checkout-offer-mismatch", "Checkout needs offer review");

      const userId = await resolvePaidBuyerIn(
        tx,
        deps,
        guest.email,
        route,
        known?.id,
        duplicate ? locked.userId : null,
        now,
      );
      const { organization } = await ensurePersonalOrganizationIn(tx, {
        id: userId,
        email: guest.email,
      });

      const [offer] = await tx
        .select({ merchantAccountId: merchantPrice.merchantAccountId })
        .from(merchantPrice)
        .innerJoin(merchantProduct, eq(merchantProduct.id, merchantPrice.merchantProductId))
        .where(
          and(
            eq(merchantPrice.identifier, guest.price.id),
            eq(merchantPrice.priceId, guest.priceId),
            eq(merchantProduct.productId, PRO_PRODUCT),
            eq(merchantProduct.identifier, guest.price.product),
          ),
        )
        .limit(1);
      if (!offer)
        throw new SubscriptionDataError("checkout-offer-mismatch", "Checkout needs offer review");
      const [customer] = await tx
        .select({ userId: merchantCustomer.userId })
        .from(merchantCustomer)
        .where(eq(merchantCustomer.identifier, signed.customer))
        .for("update");
      if (customer && customer.userId !== userId) holdBuyer();
      if (!customer)
        await tx.insert(merchantCustomer).values({
          id: `cb_mc_${createHash("sha256").update(signed.customer).digest("hex")}`,
          userId,
          merchantAccountId: offer.merchantAccountId,
          identifier: signed.customer,
          status: 1,
          createdAt: now,
        });

      const rows = await storeMembershipCheckoutRows(tx, {
        signed,
        snapshot,
        sessionId: signed.id,
        stripeSubscriptionId: signed.subscription,
        price: guest.price,
        userId,
        organizationId: organization.id,
        productId: PRO_PRODUCT,
        priceId: guest.priceId,
      });
      await tx
        .update(nativeSignupIntents)
        .set({ state: "fulfilled", userId, email: null, sessionId: signed.id, updatedAt: now })
        .where(eq(nativeSignupIntents.identityHmac, identityHmac));
      // The worker sends the welcome sign-in link once this seat is announced.
      return { ...rows, signup: "native" as const };
    });
  } catch (error) {
    if (error instanceof SignupPark)
      return recordPark(deps, { intentId: guest.intentId, identityHmac }, signed.id, error);
    throw error;
  }
}

/** Recheck the exact account under lock, including a signup that raced payment. */
export async function resolvePaidBuyerIn(
  tx: Transaction,
  deps: NativeFulfillmentDeps,
  email: string,
  route: Awaited<ReturnType<typeof resolvePaidSignupRoute>> | null,
  knownId: string | undefined,
  replayUserId: string | null,
  now: Date,
) {
  if (route?.kind === "rails") throw new SignupPark("signup-park-rails", route.reason);
  const duplicate = replayUserId !== null;
  // Sol r4 pay p6: a duplicate locks its own user by id, so a redelivery
  // after that user changed their email is still the same delivery.
  const [existing] = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(duplicate && replayUserId ? eq(users.id, replayUserId) : eq(users.email, email))
    .limit(1)
    .for("update");
  // PR 172 H3: never link or attach to a folded match.
  if (!duplicate && existing && !storedEmailIs(existing.email, email)) holdBuyer();
  let userId: string;
  if (duplicate && replayUserId) {
    if (existing?.id !== replayUserId) holdBuyer();
    userId = replayUserId;
  } else if (!route) {
    // Read as a replay, but no longer one under the lock.
    holdBuyer();
  } else if (route.kind === "existing_cb_account") {
    if (!existing || existing.id !== knownId) holdBuyer();
    // Re-check now that this transaction holds the user row. Signed-in
    // delivery locks the same row before storing a membership, so one that
    // got there first has committed and a fresh read sees it. The check
    // above only spares the lock in the common case.
    if (await deps.existingUserHasMembership(existing.id))
      throw new SignupPark("signup-park-existing-billing", "billing");
    userId = existing.id;
  } else if (existing) {
    // Sol r2 pay p6: an account created for this address since the route
    // read gets the same under-lock billing check as an existing account:
    // attach the seat to it, or park. Never a second account.
    if (await deps.existingUserHasMembership(existing.id))
      throw new SignupPark("signup-park-existing-billing", "billing");
    userId = existing.id;
  } else {
    userId = deps.newUserId();
    await tx.insert(users).values({
      id: userId,
      email: email,
      fields: route.kind === "cb_link" ? { legacyRailsUserId: route.railsUserId } : {},
      createdAt: now,
    });
  }
  // Sol r3 pay p6: the identity is bound by now, so suppression (or the
  // erasure sentinel) parks this intent like the route's suppressed park.
  if (isErasureSentinelUser({ id: userId, email: email }) || (await deps.isSuppressed(tx, email)))
    throw new SignupPark("signup-park-rails", "suppressed");

  return userId;
}
