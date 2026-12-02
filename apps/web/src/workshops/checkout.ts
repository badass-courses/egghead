"use server";

import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { getCheckoutCustomer } from "../subscriptions/checkout-customer";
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
    if (error instanceof ErasureSentinelRefusal || error instanceof FixedMessageError)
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
  const origin = workshopCheckoutOrigin(
    getSiteUrl(),
    (await headers()).get("origin"),
    getEggheadRuntime(),
  );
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
  const customerId = user?.id
    ? await getCheckoutCustomer({
        user: { id: user.id, email: user.email ?? null },
        emailPolicy: "optional",
        merchantAccountId: merchantProduct.merchantAccountId,
        live: services.live,
        adapter,
        customers: services.payments.stripe.customers,
        findCustomerOwner: async (id) =>
          (await getEggheadDatabase().query.merchantCustomer.findFirst({
            columns: { userId: true },
            where: eq(merchantCustomer.identifier, id),
          })) ?? null,
      })
    : null;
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
  const session = await services.payments.stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: [{ price: stripePrice.id, quantity: 1 }],
      ...(customerId ? { customer: customerId } : { customer_creation: "always" }),
      metadata,
      success_url: `${origin}${path}/thanks?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${path}?cancelled=1`,
    },
    { idempotencyKey: workshopCheckoutIdempotencyKey(workshop.id, input.requestId) },
  );
  if (!session.url || session.livemode !== services.live)
    throw new Error("Invalid Workshop checkout session");
  redirect(session.url);
}
