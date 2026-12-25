import { isEggheadFreeMode } from "../../../../free-mode";
import { isMembershipProduct } from "../../../../subscriptions/catalog";
import { handleSubscriptionDeletion } from "../../../../subscriptions/webhook";
import { handlers } from "../../../../coursebuilder/config";
import { NextRequest } from "next/server";
import { isWorkshopProduct } from "../../../../workshops/catalog";
import { getWorkshopPayments } from "../../../../workshops/payments";
import { getEnv } from "../../../../env";
import { isReadOnlyBeta } from "../../../../runtime";
import { checkoutSessionCompletedEvent } from "@coursebuilder/core/schemas/stripe/checkout-session-completed";
import { STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT } from "@coursebuilder/core/events/stripe";
import { inngest } from "../../../../inngest/client";
import { localWorkshopPurchasesEnabled } from "../../../../workshops/checkout-contract";

function courseBuilderPath(request: Request) {
  return new URL(request.url).pathname.replace(/\/+$/, "");
}

/** The site uses one route for each method. The package's others are closed. */
const OPEN = {
  GET: "/api/coursebuilder/session",
  POST: "/api/coursebuilder/webhook/stripe",
};
const closed = () => new Response(null, { status: 404 });

async function dedicatedCheckoutResponse(request: NextRequest) {
  if (courseBuilderPath(request).split("/")[3] !== "checkout") return null;
  const url = new URL(request.url);
  const productIds = url.searchParams.getAll("productId");
  const productId = productIds[0];
  if (productIds.length !== 1 || !productId)
    return Response.json({ error: "Choose one product to purchase" }, { status: 403 });
  if (await isWorkshopProduct(productId))
    return Response.json({ error: "Use the Workshop landing page to purchase" }, { status: 403 });
  // The SDK creates a session before redirecting to its login page. Start
  // memberships on /pricing so ownership and the existing seat are checked first.
  if (await isMembershipProduct(productId)) return Response.redirect(new URL("/pricing", url), 303);
  return null;
}
function freeModeCommerceResponse(request: Request): Response | null {
  const action = courseBuilderPath(request).split("/")[3];
  return isEggheadFreeMode() && (action === "checkout" || action === "prices-formatted")
    ? Response.json({ error: "Checkout is closed while egghead content is free" }, { status: 403 })
    : null;
}

export async function GET(request: NextRequest) {
  const freeModeResponse = freeModeCommerceResponse(request);
  if (freeModeResponse) return freeModeResponse;
  const open = courseBuilderPath(request) === OPEN.GET;
  if (isReadOnlyBeta() && !open) return closed();
  const dedicatedCheckout = await dedicatedCheckoutResponse(request);
  if (dedicatedCheckout) return dedicatedCheckout;
  return open ? handlers.GET(request) : closed();
}
export async function POST(request: NextRequest) {
  const freeModeResponse = freeModeCommerceResponse(request);
  if (freeModeResponse) return freeModeResponse;
  const open = courseBuilderPath(request) === OPEN.POST;
  if (isReadOnlyBeta()) {
    return open ? Response.json({ received: true, skipped: "writes-blocked" }) : closed();
  }
  const dedicatedCheckout = await dedicatedCheckoutResponse(request);
  if (dedicatedCheckout) return dedicatedCheckout;
  if (!open) return closed();
  if (localWorkshopPurchasesEnabled()) {
    const services = getWorkshopPayments();
    const signature = request.headers.get("stripe-signature");
    const secret = getEnv("STRIPE_WEBHOOK_SECRET");
    if (services && signature && secret) {
      const payload = await request.clone().text();
      const event = (() => {
        try {
          return services.payments.stripe.webhooks.constructEvent(payload, signature, secret);
        } catch {
          return null;
        }
      })();
      if (!event) return Response.json({ error: "Invalid Stripe signature" }, { status: 400 });
      if (
        event.type === "checkout.session.async_payment_succeeded" &&
        event.data.object.metadata?.["workshopId"] &&
        !event.livemode
      ) {
        const stripeEvent = checkoutSessionCompletedEvent.parse({
          ...event,
          type: "checkout.session.completed",
        });
        await inngest.send({
          name: STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT,
          data: { stripeEvent },
        });
        return Response.json({ received: true });
      }
    }
  }
  return (
    (await handleSubscriptionDeletion(request, () => handlers.POST(request))) ??
    handlers.POST(request)
  );
}
