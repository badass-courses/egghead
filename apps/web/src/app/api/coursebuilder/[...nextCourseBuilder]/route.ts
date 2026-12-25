import { isEggheadFreeMode } from "../../../../free-mode";
import { isMembershipProduct } from "../../../../subscriptions/catalog";
import { handleSubscriptionDeletion } from "../../../../subscriptions/webhook";
import { handlers } from "../../../../coursebuilder/config";
import { NextRequest } from "next/server";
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

/**
 * The site uses one route for each method, matched on the whole path. The
 * package's other routes are closed, and so is any it adds later.
 */
const OPEN = {
  GET: "/api/coursebuilder/session",
  POST: "/api/coursebuilder/webhook/stripe",
};
const isOpen = (request: Request, method: keyof typeof OPEN) =>
  new URL(request.url).pathname === OPEN[method];

/** Old membership checkout links start again on /pricing. */
async function closedResponse(request: NextRequest) {
  const url = new URL(request.url);
  const [productId, ...others] = url.searchParams.getAll("productId");
  const membershipLink =
    courseBuilderPath(request).split("/")[3] === "checkout" &&
    productId &&
    others.length === 0 &&
    !isReadOnlyBeta() &&
    (await isMembershipProduct(productId));
  return membershipLink
    ? Response.redirect(new URL("/pricing", url), 303)
    : new Response(null, { status: 404 });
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
  return isOpen(request, "GET") ? handlers.GET(request) : closedResponse(request);
}
export async function POST(request: NextRequest) {
  const freeModeResponse = freeModeCommerceResponse(request);
  if (freeModeResponse) return freeModeResponse;
  if (!isOpen(request, "POST")) return closedResponse(request);
  if (isReadOnlyBeta()) return Response.json({ received: true, skipped: "writes-blocked" });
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
