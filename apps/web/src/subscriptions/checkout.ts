import { discountKey, type DiscountTerms } from "@egghead/discounts/catalog";
import { matchesDiscountSession } from "@egghead/discounts/stripe";
import { randomUUID } from "node:crypto";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { assertCheckoutNotErasureSentinel } from "./erasure-sentinel";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { expireStripeSubscriptionCheckoutSession } from "../coursebuilder/stripe-provider";
import { getEggheadDatabase } from "../db/adapter";
import { knownErrorCode } from "../db/known-error-code";
import { getMembershipDatabase, getMembershipSqlClient } from "./database";
import { mysqlSignupRouteReaders } from "../signup/signup-route";
import {
  users,
  organization as organizationTable,
  merchantCustomer,
  merchantAccount as merchantAccountTable,
} from "../db/schema";
import { getEggheadRuntime } from "../db/local-docker";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  CHECKOUT_RESERVATION_FIELD,
  decideCheckoutReservation,
  readCheckoutReservation,
  releaseCheckoutReservation,
  subscriptionCheckoutIdempotencyKey,
} from "./checkout-reservation";
import { getActiveMembershipProduct, getMembershipServices } from "./catalog";
import { ensurePersonalOrganization } from "./personal-organization";
import { buyerHasHeldPayment } from "../signup/native-signup-runtime";
import {
  checkoutSupportReference,
  logFingerprint,
  reportSubscriptionReceipt,
  FixedMessageError,
  safeErrorSummary,
} from "./alerts";
import {
  type CheckoutRefusalCause,
  type CheckoutRefusalReason,
  reportCheckoutRefused,
} from "./checkout-refusal-log";
import { getCurrentSubscriptionForUser, hasLibraryAccess } from "./status";
import { subscriptionCheckoutQuantitySchema } from "./team-contracts";

import { productionWriterRequested } from "./production";
import {
  EndedPlanUnreadError,
  MissingCustomerError,
  isIndividualSelection,
  membershipPortalConfiguration,
} from "./pilot";
import { getEggheadMysqlPool } from "../db/local-docker";
import { importedPlan } from "../signup/old-plan";
import { PRO_PRODUCT } from "./public-offer";
import {
  checkoutBilling,
  runtimeLapsedReturnerReaders,
  unlinkedBuyerRefusal,
} from "./lapsed-returner";
import { resolveProPrice } from "./volume-price";
import { resolveCheckoutPrice } from "@coursebuilder/commerce/resolve-checkout-price";
import { CheckoutCustomerRefusedError, getCheckoutCustomer } from "./checkout-customer";
import { buyerPlanOwner } from "./guest-portal";
import { guestCustomerIntent, type PlanOwner } from "@egghead/core/own-plan";
import { builderCheckout, builderCustomers, expireBuilderCheckout } from "./builder-payments";
import { hostedMembershipCheckout } from "@egghead/core/membership-offer";
import { membershipCheckoutOrigin, subscriptionCheckoutReady } from "./configuration";
import { allowsEggheadSite, isEggheadSubscription } from "@egghead/core/egghead-tenant";
import { assertMembershipWritesAllowed } from "./write-policy";

const organizationFieldsSchema = z.record(z.string(), z.unknown());

async function reserveSubscriptionCheckout(
  userId: string,
  organizationId: string,
  productId: string,
  priceId: string,
  quantity: number,
  country: string,
  payments: StripePaymentAdapter,
  returnTo?: string,
  discount?: DiscountTerms,
) {
  const db = getMembershipDatabase();
  const decide = (confirmedExpiredSessionId?: string) =>
    db.transaction(async (transaction) => {
      const [storedOrganization] = await transaction
        .select({ fields: organizationTable.fields })
        .from(organizationTable)
        .where(eq(organizationTable.id, organizationId))
        .for("update");
      if (!storedOrganization) {
        throw new FixedMessageError(
          "Unable to reserve subscription checkout for the organization.",
        );
      }

      const parsedFields = organizationFieldsSchema.safeParse(storedOrganization.fields ?? {});
      const fields = parsedFields.success ? parsedFields.data : {};
      const current = readCheckoutReservation(fields[CHECKOUT_RESERVATION_FIELD]);
      const decision = decideCheckoutReservation({
        current,
        returnTo,
        discount,
        country,
        now: Math.floor(Date.now() / 1000),
        productId,
        priceId,
        quantity,
        token: randomUUID(),
        ...(confirmedExpiredSessionId ? { confirmedExpiredSessionId } : {}),
      });
      if (decision.kind === "expire") {
        if (!current) throw new FixedMessageError("Missing checkout reservation");
        return { ...decision, attempt: current.token };
      }
      if (decision.kind !== "replace") return decision;

      await transaction
        .update(organizationTable)
        .set({
          fields: {
            ...fields,
            [CHECKOUT_RESERVATION_FIELD]: decision.reservation,
          },
        })
        .where(eq(organizationTable.id, organizationId));

      return decision;
    });

  const first = await decide();
  if (first.kind !== "expire") return first;

  try {
    const result = productionWriterRequested()
      ? await closeIndividualCheckout(payments, {
          userId,
          organizationId,
          attempt: first.attempt,
          sessionId: first.sessionId,
        })
      : await expireStripeSubscriptionCheckoutSession(first.sessionId, payments);
    if (result !== "expired") return { kind: "pending" } as const;
  } catch (error) {
    console.warn("Unable to expire Stripe checkout session", {
      error: safeErrorSummary(error),
      organizationId,
      productId,
      sessionFingerprint: checkoutSupportReference(first.sessionId),
    });
    return { kind: "pending" } as const;
  }

  const next = await decide(first.sessionId);
  return next.kind === "expire" ? ({ kind: "pending" } as const) : next;
}

/**
 * Close one of this buyer's individual checkout sessions through builder, after
 * checking in Stripe that it is this reservation's. Returns the status builder
 * read back: `expired`, or `complete` when it was already paid. Builder closes an
 * open, unpaid session, including one whose card was declined, and answers
 * `expired` only once nothing of it can be paid: its plan has ended and every
 * invoice is void. Anything else it refuses (throws).
 */
export async function closeIndividualCheckout(
  payments: StripePaymentAdapter,
  owner: { userId: string; organizationId: string; attempt: string; sessionId: string },
) {
  const { userId, organizationId, attempt, sessionId } = owner;
  const previous = await payments.stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["customer"],
  });
  const customer = previous.customer;
  const customerId = typeof customer === "string" ? customer : customer?.id;
  // The session below names this user. Its customer may name only the signed-out
  // purchase it came from, and builder asks for that intent. Our own rows needn't
  // prove it here, as they do for a sale: this can only close this user's own page.
  const signupIntentId =
    customer && typeof customer === "object" && !customer.deleted
      ? guestCustomerIntent(customer.metadata)
      : null;
  if (
    !customerId ||
    previous.metadata?.["userId"] !== userId ||
    previous.metadata["organizationId"] !== organizationId ||
    previous.metadata["egghead_checkout_id"] !== attempt
  )
    throw new FixedMessageError("Cannot verify the prior checkout");
  return expireBuilderCheckout({
    action: "expire",
    ...(signupIntentId === null ? {} : { signupIntentId }),
    userId,
    customerId,
    organizationId,
    attempt,
    sessionId,
  });
}

/** Drop a sessionless reservation after a refusal, so the next attempt is not "pending". */
async function releaseSubscriptionCheckout(organizationId: string, reservationToken: string) {
  const db = getMembershipDatabase();
  await db.transaction(async (transaction) => {
    const [storedOrganization] = await transaction
      .select({ fields: organizationTable.fields })
      .from(organizationTable)
      .where(eq(organizationTable.id, organizationId))
      .for("update");
    const parsedFields = organizationFieldsSchema.safeParse(storedOrganization?.fields ?? {});
    const released = releaseCheckoutReservation(
      parsedFields.success ? parsedFields.data : {},
      reservationToken,
    );
    if (released)
      await transaction
        .update(organizationTable)
        .set({ fields: released })
        .where(eq(organizationTable.id, organizationId));
  });
}

async function storeSubscriptionCheckoutSession(
  organizationId: string,
  reservationToken: string,
  session: { expiresAt: number; id: string },
) {
  const db = getMembershipDatabase();

  await db.transaction(async (transaction) => {
    const [storedOrganization] = await transaction
      .select({ fields: organizationTable.fields })
      .from(organizationTable)
      .where(eq(organizationTable.id, organizationId))
      .for("update");
    if (!storedOrganization) {
      throw new FixedMessageError("Unable to store subscription checkout for the organization.");
    }

    const parsedFields = organizationFieldsSchema.safeParse(storedOrganization.fields ?? {});
    const fields = parsedFields.success ? parsedFields.data : {};
    const reservation = readCheckoutReservation(fields[CHECKOUT_RESERVATION_FIELD]);
    if (!reservation || reservation.token !== reservationToken) {
      throw new FixedMessageError(
        "Subscription checkout reservation changed before the session was stored.",
      );
    }

    await transaction
      .update(organizationTable)
      .set({
        fields: {
          ...fields,
          [CHECKOUT_RESERVATION_FIELD]: {
            ...reservation,
            sessionExpiresAt: session.expiresAt,
            sessionId: session.id,
          },
        },
      })
      .where(eq(organizationTable.id, organizationId));
  });
}

type MembershipServices = NonNullable<ReturnType<typeof getMembershipServices>>;

/** The pilot's price, catalogue and site checks for a hosted membership
 * checkout: the live Stripe price must be recurring, in the configured mode,
 * mapped to its merchant product, inside the egghead catalogue, and its
 * product must allow the egghead site. Shared by signed-in and native signup
 * checkout so both take payment only for what the signed webhook accepts.
 */
export async function verifyHostedMembershipPrice({
  services,
  productId,
  priceId,
  volume,
}: {
  services: MembershipServices;
  productId: string;
  priceId: string;
  volume: Awaited<ReturnType<typeof resolveProPrice>> | null;
}) {
  const { adapter, payments, configuration, db } = services;
  const { stripePrice, merchantProduct } =
    volume ??
    (await resolveCheckoutPrice({
      productId,
      priceId,
      adapter: { ...adapter, getProduct: (id) => adapter.getProduct(id, false) },
      paymentsAdapter: payments,
    }));
  const merchantAccount = await db.query.merchantAccount.findFirst({
    where: and(
      eq(merchantAccountTable.id, merchantProduct.merchantAccountId),
      eq(merchantAccountTable.status, 1),
    ),
  });
  if (!merchantAccount) {
    throw new FixedMessageError("Membership checkout requires an active merchant account");
  }
  if (!stripePrice.recurring || stripePrice.livemode !== configuration.live)
    throw new FixedMessageError("Membership price must match the configured Stripe mode");
  const stripeProductId =
    typeof stripePrice.product === "string" ? stripePrice.product : stripePrice.product?.id;
  if (stripeProductId !== merchantProduct.identifier)
    throw new FixedMessageError(
      "Membership Stripe price product does not match its merchant mapping",
    );
  if (
    !isEggheadSubscription(
      {
        items: { data: [{ price: { id: stripePrice.id, product: stripeProductId } }] },
      },
      {},
      configuration.localPreview
        ? { products: [merchantProduct.identifier], prices: [] }
        : undefined,
    )
  )
    throw new FixedMessageError("Membership price is outside the egghead catalogue");
  // Avoid taking payment for a product that the signed webhook would refuse.
  const stripeProduct = await payments.stripe.products.retrieve(merchantProduct.identifier);
  if (
    stripeProduct.deleted ||
    !allowsEggheadSite(stripeProduct.metadata["site"]) ||
    (volume &&
      (!stripeProduct.active ||
        stripeProduct.livemode !== configuration.live ||
        stripeProduct.id !== stripeProductId))
  )
    throw new FixedMessageError("Membership product is outside the egghead site");
  return { stripePrice, merchantProduct };
}

/** Refuse a signed-in buyer, and log which rule did it. Never an address or an id. */
function refuseBuyer<Reason extends CheckoutRefusalReason>(
  reason: Reason,
  cause: CheckoutRefusalCause,
) {
  reportCheckoutRefused(reason, cause);
  return { status: "refused", reason } as const;
}

export async function membershipBuyerRefusal(user: { id: string; email: string }) {
  await assertCheckoutNotErasureSentinel(user);
  if (!user.email || !z.email().safeParse(user.email).success)
    return refuseBuyer("missing-email", "missing-email");
  if (await runtimeSuppressionCheck("access")(user.email))
    return refuseBuyer("contact-support", "suppressed");
  // Set when the import can't have brought this account's old plan: it never linked the
  // account, or left it alone because its address was blocked at the time.
  let notImported = false;
  if (productionWriterRequested()) {
    // Login-only links establish control of the inbox. Only the verified
    // account behind that session may pay, under the address it has now.
    const [account] = await getEggheadDatabase()
      .select({
        email: users.email,
        verified: users.emailVerified,
        railsUserId: users.legacyRailsUserId,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (!account?.verified) return refuseBuyer("contact-support", "unverified");
    if (account.email !== user.email) return refuseBuyer("contact-support", "address-changed");
    notImported = !account.railsUserId || (await runtimeSuppressionCheck("send")(user.email));
  }
  // They've paid already, and access is still on its way. Support finishes it.
  // Read before access: a delivery gives access and closes the order in one
  // step, so one that lands between the reads is seen by whichever comes next.
  if (await buyerHasHeldPayment(user.email)) return refuseBuyer("contact-support", "held-payment");
  const currentSubscription = await getCurrentSubscriptionForUser(user.id);
  if (currentSubscription) return refuseBuyer("existing", "current-plan");
  if (await hasLibraryAccess(user.id)) return refuseBuyer("already-covered", "library-access");
  // Someone can pay on the old site without library access: a team's owner without
  // a seat, or a payment that failed. The billing check further on goes by the
  // account's address, and Stripe may have another.
  try {
    const oldPlan = await importedPlan(user.id);
    if (oldPlan === "running") return refuseBuyer("billing-elsewhere", "old-site-plan");
    if (oldPlan === "missing") return refuseBuyer("contact-support", "old-plan-missing");
    // That goes by what the import linked. Where it can't know, ask by address.
    if (notImported) {
      const refused = await unlinkedBuyerRefusal(
        user.email,
        mysqlSignupRouteReaders(getMembershipSqlClient()),
        Date.now(),
      );
      if (refused === "live_rails_subscription") return refuseBuyer("billing-elsewhere", refused);
      if (refused === "index_unavailable") return refuseBuyer("checkout-retry", refused);
      if (refused) return refuseBuyer("contact-support", refused);
    }
  } catch (error) {
    console.error("[billing] Old-site plan was not read", knownErrorCode(error));
    return refuseBuyer("checkout-retry", "old-site-unread");
  }

  return null;
}

/**
 * The buyer's saved Stripe customer for one merchant account. The membership
 * writer allows only this account-scoped lookup, never CourseBuilder's
 * `getMerchantCustomerForUserId`, which filters by user alone.
 */
export async function findMembershipCustomer(
  db: MembershipServices["db"],
  userId: string,
  merchantAccountId: string,
) {
  const mapping = await db.query.merchantCustomer.findFirst({
    where: and(
      eq(merchantCustomer.userId, userId),
      eq(merchantCustomer.merchantAccountId, merchantAccountId),
    ),
  });
  return mapping ? { ...mapping, status: mapping.status ?? 0 } : null;
}

export async function membershipCheckoutCustomer(
  services: MembershipServices,
  user: { id: string; email: string },
  merchantAccountId: string,
  signupIntentId?: string,
) {
  const { adapter, db, configuration, payments } = services;
  return getCheckoutCustomer({
    user: { id: user.id, email: user.email },
    merchantAccountId,
    signupIntentId,
    live: configuration.live,
    adapter: {
      getMerchantCustomerForUserId: (userId) =>
        findMembershipCustomer(db, userId, merchantAccountId),
      createMerchantCustomer: adapter.createMerchantCustomer.bind(adapter),
    },
    customers: configuration.live
      ? builderCustomers(payments.stripe, user.id)
      : payments.stripe.customers,
    findCustomerOwner: async (resolvedCustomerId) => {
      const saved = await db.query.merchantCustomer.findFirst({
        where: eq(merchantCustomer.identifier, resolvedCustomerId),
      });
      return saved ? { userId: saved.userId } : null;
    },
  });
}

/** Validates a selected active membership and starts its hosted Stripe Checkout session. */
export async function createMembershipCheckout(input: {
  user: { id: string; email: string };
  productId: string;
  priceId: string;
  quantity: number;
  offer?: unknown;
  returnTo?: string;
  quotedCents?: unknown;
  discount?: unknown;
  requestOrigin: string | null;
  country: string;
}) {
  assertMembershipWritesAllowed();
  if (
    !subscriptionCheckoutReady() ||
    input.offer === "team" ||
    (productionWriterRequested() && !isIndividualSelection(input.offer, input.quantity))
  )
    return { status: "refused", reason: "checkout-closed" } as const;
  const { user, productId, priceId, quantity, country } = input;
  if (
    input.discount !== undefined &&
    (productId !== PRO_PRODUCT ||
      !isIndividualSelection(input.offer, quantity) ||
      process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] !== "1")
  )
    return { status: "refused", reason: "invalid-product" } as const;
  const refusal = await membershipBuyerRefusal(user);
  if (refusal) return refusal;
  if (!subscriptionCheckoutQuantitySchema.safeParse(quantity).success)
    return { status: "refused", reason: "invalid-seats" } as const;
  const services = getMembershipServices();
  if (!services) return { status: "refused", reason: "not-configured" } as const;
  const { payments, configuration, db } = services;
  const product = await getActiveMembershipProduct(productId);

  const price = product?.prices.find((candidate) => candidate.id === priceId);
  if (!price || (configuration.live && productId !== PRO_PRODUCT)) {
    return { status: "refused", reason: "invalid-product" } as const;
  }

  const origin = membershipCheckoutOrigin(
    process.env["NEXT_PUBLIC_APP_URL"] ?? process.env["COURSEBUILDER_URL"],
    input.requestOrigin,
    getEggheadRuntime(),
  );

  // Check the entire price and the amount shown in the submitted form before
  // creating an organization, reserving a checkout or contacting a customer.
  const volume =
    productId === PRO_PRODUCT
      ? await resolveProPrice(
          services,
          price,
          quantity,
          input.quotedCents,
          input.discount === undefined ? undefined : { country, offer: input.discount },
        )
      : null;
  let billing: "clear" | "lapsed" = "clear";
  let owner: PlanOwner = { userId: user.id };
  if (configuration.live) {
    if (!productionWriterRequested())
      return { status: "refused", reason: "checkout-closed" } as const;
    // An abandoned team checkout leaves a mirror that never expires on its own,
    // and a declined team card leaves a plan the billing check refuses. Settle
    // this buyer's own team attempt first; the billing check below still runs.
    // Imported here: team checkout already imports this module.
    const { settleTeamMirror } = await import("./team-mirror-settle");
    if ((await settleTeamMirror(services, user, input.requestOrigin)) === "pending")
      return { status: "refused", reason: "checkout-pending" } as const;
    const customer = await findMembershipCustomer(
      db,
      user.id,
      volume?.merchantProduct.merchantAccountId ?? "",
    );
    // A lapsed Rails payer buys on a fresh CB customer only after routing's own
    // suppression and legacy-index checks also clear the address; the session
    // is then stamped so fulfilment routes again (PR 230 r3). Someone whose own
    // plan here is over buys on the customer they have.
    try {
      owner = await buyerPlanOwner(
        payments.stripe,
        getEggheadMysqlPool,
        user.id,
        customer?.identifier,
      );
      const history = await checkoutBilling(
        payments.stripe,
        user.email,
        { kind: "signed-in", userId: user.id },
        { customerId: customer?.identifier, readers: runtimeLapsedReturnerReaders, owner },
      );
      if (typeof history === "object") return refuseBuyer("billing-elsewhere", history.refused);
      billing = history;
    } catch (error) {
      if (error instanceof MissingCustomerError)
        return refuseBuyer("contact-support", "customer-missing");
      if (!(error instanceof EndedPlanUnreadError)) throw error;
      return refuseBuyer("checkout-retry", `${error.unread}-unread`);
    }
    await membershipPortalConfiguration(payments.stripe);
  }
  const { organization } = await ensurePersonalOrganization({
    id: user.id,
    email: user.email,
  });
  const terms = volume?.terms;
  const checkoutDecision = await reserveSubscriptionCheckout(
    user.id,
    organization.id,
    productId,
    priceId,
    quantity,
    country,
    payments,
    input.returnTo,
    terms,
  );
  if (checkoutDecision.kind === "pending") {
    return { status: "refused", reason: "checkout-pending" } as const;
  }
  const checkoutReservation = checkoutDecision.reservation;
  let checkoutRedirect: string;

  try {
    const { stripePrice, merchantProduct } = await verifyHostedMembershipPrice({
      services,
      productId,
      priceId,
      volume,
    });
    const customerId = await membershipCheckoutCustomer(
      services,
      user,
      merchantProduct.merchantAccountId,
      owner.signupIntentId,
    );
    const order = {
      ...(terms ? { discount: { coupon: terms.coupon, snapshot: JSON.stringify(terms) } } : {}),
      userId: user.id,
      organizationId: organization.id,
      productId,
      priceId,
      country: checkoutReservation.country,
      token: checkoutReservation.token,
      returnTo: checkoutReservation.returnTo,
      stripePriceId: stripePrice.id,
      customerId,
      quantity,
      origin,
      live: configuration.live,
      ...(checkoutReservation.checkoutExpiresAt
        ? { expiresAt: checkoutReservation.checkoutExpiresAt }
        : {}),
    };
    const session = configuration.live
      ? await builderCheckout({
          action: "checkout",
          ...(checkoutReservation.returnTo ? { returnTo: checkoutReservation.returnTo } : {}),
          ...(terms
            ? {
                discount: {
                  selection: terms.selection,
                  key: discountKey(terms),
                  snapshot: JSON.stringify(terms),
                },
              }
            : {}),
          ...(billing === "lapsed" ? { lapsedReturner: true } : {}),
          userId: user.id,
          ...(owner.signupIntentId ? { signupIntentId: owner.signupIntentId } : {}),
          organizationId: organization.id,
          priceId,
          customerId,
          stripePriceId: stripePrice.id,
          country: checkoutReservation.country,
          attempt: checkoutReservation.token,
          // Only as the reservation pinned it: an older attempt replays without one.
          ...(checkoutReservation.checkoutExpiresAt
            ? { expiresAt: checkoutReservation.checkoutExpiresAt }
            : {}),
        })
      : await payments.stripe.checkout.sessions.create(hostedMembershipCheckout(order), {
          idempotencyKey: subscriptionCheckoutIdempotencyKey(checkoutReservation.token),
        });
    if (
      !session.url ||
      session.livemode !== configuration.live ||
      (terms && !configuration.live && !matchesDiscountSession(session, terms))
    )
      throw new FixedMessageError("Invalid Stripe checkout session");
    await storeSubscriptionCheckoutSession(organization.id, checkoutReservation.token, {
      id: session.id,
      expiresAt: session.expires_at,
    });
    reportSubscriptionReceipt("checkout-opened", {
      reference: checkoutSupportReference(session.id),
    });
    checkoutRedirect = session.url;
  } catch (error) {
    if (error instanceof ErasureSentinelRefusal) {
      // This refusal happens before session creation; do not leave a buyer
      // stuck behind a sessionless reservation after approved support repair.
      await releaseSubscriptionCheckout(organization.id, checkoutReservation.token);
      throw error;
    }
    if (error instanceof CheckoutCustomerRefusedError) {
      console.warn("Subscription checkout customer could not be verified", {
        reason: error.reason,
        organizationId: organization.id,
      });
      await releaseSubscriptionCheckout(organization.id, checkoutReservation.token);
      if (error.reason === "unverified_site")
        return { status: "refused", reason: "contact-support" } as const;
      return { status: "refused", reason: "billing-elsewhere" } as const;
    }
    console.error("Subscription checkout failed", {
      error: safeErrorSummary(error),
      organizationId: organization.id,
      productId,
      priceId,
      quantity,
      reservationFingerprint: logFingerprint(checkoutReservation.token),
    });
    throw error;
  }

  return { status: "ready", url: checkoutRedirect } as const;
}
