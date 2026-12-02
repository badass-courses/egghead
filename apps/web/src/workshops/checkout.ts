"use server";

import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { createHash } from "node:crypto";
import { CheckoutCustomerRefusedError } from "../subscriptions/checkout-customer";
import { FixedMessageError } from "../subscriptions/alerts";
import { merchantCustomer } from "../db/schema";
import { assertCheckoutNotErasureSentinel } from "../subscriptions/erasure-sentinel";
import { isEggheadFreeMode } from "../free-mode";
import { redirect } from "next/navigation";
import { z } from "zod";
import { resolveCheckoutPrice } from "@coursebuilder/commerce/resolve-checkout-price";
import { getCourseBuilderAdapter, getEggheadDatabase } from "../db/adapter";
import { assertCommerceWritesAllowed, getEggheadRuntime } from "../db/local-docker";
import { getCurrentUser } from "../coursebuilder/current-user";
import { getSiteUrl } from "../coursebuilder/stripe-provider";
import { getPublishedWorkshop, getWorkshopOffer } from "./catalog";
import { getWorkshopPayments, workshopCheckoutOrigin } from "./payments";
import { canPurchaseWorkshop, workshopCheckoutIdempotencyKey } from "./checkout-contract";

export async function startWorkshopCheckout(data: FormData) {
  try {
    return await createWorkshopCheckout(data);
  } catch (error) {
    if (
      error instanceof ErasureSentinelRefusal ||
      error instanceof CheckoutCustomerRefusedError ||
      error instanceof FixedMessageError
    )
      redirect("/checkout/support");
    throw error;
  }
}

async function createWorkshopCheckout(data: FormData) {
  if (isEggheadFreeMode()) redirect("/courses");
  assertCommerceWritesAllowed();
  const input = z
    .object({ workshopId: z.string().min(1).max(200), requestId: z.uuid() })
    .parse(Object.fromEntries(data));
  const workshop = await getPublishedWorkshop(input.workshopId);
  if (!workshop) throw new Error("Workshop is not published");
  const offer = await getWorkshopOffer(workshop);
  const services = getWorkshopPayments();
  if (
    !offer ||
    !services ||
    !canPurchaseWorkshop({
      state: workshop.fields.state,
      hasOffer: true,
      startsAt: workshop.fields.startsAt,
    })
  )
    throw new Error("Workshop is not available for purchase");
  workshopCheckoutOrigin(getSiteUrl(), (await headers()).get("origin"), getEggheadRuntime());
  // Stable configured return URLs keep both Stripe parameters and their hash
  // independent of equivalent allowed Origin headers on retries.
  const origin = new URL(getSiteUrl()).origin;
  const adapter = getCourseBuilderAdapter();
  const { stripePrice, merchantProduct } = await resolveCheckoutPrice({
    productId: offer.productId,
    priceId: offer.priceId,
    adapter,
    paymentsAdapter: services.payments,
  });
  if (stripePrice.recurring || stripePrice.livemode !== services.live)
    throw new Error("Expected a one-time Workshop price in the configured Stripe mode");
  const user = await getCurrentUser();
  await assertCheckoutNotErasureSentinel(user);
  if (user?.id) {
    const mapping = await adapter.getMerchantCustomerForUserId(user.id);
    if (mapping) {
      await assertCheckoutNotErasureSentinel({ id: mapping.userId }, mapping.identifier);
      // identifier is UNIQUE: the immutable Stripe-id lookup has one owner.
      const owner = await getEggheadDatabase().query.merchantCustomer.findFirst({
        columns: { userId: true },
        where: eq(merchantCustomer.identifier, mapping.identifier),
      });
      if (owner) await assertCheckoutNotErasureSentinel({ id: owner.userId }, mapping.identifier);
      if (mapping.userId !== user.id)
        throw new FixedMessageError("Workshop customer mapping does not match this buyer");
      if (mapping.merchantAccountId === merchantProduct.merchantAccountId) {
        let customer: Awaited<ReturnType<typeof services.payments.stripe.customers.retrieve>>;
        try {
          customer = await services.payments.stripe.customers.retrieve(mapping.identifier);
        } catch {
          throw new FixedMessageError("Workshop customer verification temporarily unavailable");
        }
        // Deleted and foreign-merchant records use the original fresh flow.
        if (!customer.deleted)
          await assertCheckoutNotErasureSentinel(
            { id: customer.metadata["userId"] ?? null, email: customer.email },
            customer.id,
          );
      }
    }
  }
  // A one-time Workshop never changes or inherits a membership customer.
  // Imported Rails buyers retain the original fresh Checkout flow.
  const metadata = {
    workshopId: workshop.id,
    productId: offer.productId,
    priceId: offer.priceId,
    product: workshop.fields.title,
    bulk: "false",
    country: "US",
    cbPricingContract: "v1",
    expectedTotalCents: String(stripePrice.unit_amount),
    subtotalCents: String(stripePrice.unit_amount),
    ...(user?.id ? { userId: user.id } : {}),
  };
  const path = `/workshops/${encodeURIComponent(workshop.id)}`;
  const parameters = {
    mode: "payment" as const,
    line_items: [{ price: stripePrice.id, quantity: 1 }],
    customer_creation: "always" as const,
    ...(user?.email ? { customer_email: user.email } : {}),
    metadata,
    success_url: `${origin}${path}/thanks?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}${path}?cancelled=1`,
  };
  const idempotencyKey = `workshop-checkout:v2:${createHash("sha256")
    .update(
      JSON.stringify([workshopCheckoutIdempotencyKey(workshop.id, input.requestId), parameters]),
    )
    .digest("hex")}`;
  const session = await services.payments.stripe.checkout.sessions.create(parameters, {
    idempotencyKey,
  });
  if (!session.url || session.livemode !== services.live)
    throw new Error("Invalid Workshop checkout session");
  redirect(session.url);
}
