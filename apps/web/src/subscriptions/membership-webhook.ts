import { hasTeamMark, teamEvidence } from "./team-fulfillment";
import { membershipTopic, publishMembershipEvent } from "./membership-events";
import {
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  checkoutSupportReference,
} from "./alerts";
import { DISPUTE_WRITES_BLOCKED } from "./dispute-cancel";
import { decideEventOwnership } from "./ownership-seam";
import {
  STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT,
  STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT,
} from "@coursebuilder/core/events/stripe";
import { checkoutSessionCompletedEvent } from "@coursebuilder/core/schemas/stripe/checkout-session-completed";
import { customerSubscriptionUpdatedEvent } from "@coursebuilder/core/schemas/stripe/customer-subscription-updated";
import { z } from "zod";
import { getMembershipStripeProvider } from "../coursebuilder/stripe-provider";
import { inngest } from "../inngest/client";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import { invoiceWithoutPlan, isBillingSignal } from "./billing-signals";
import { productionWriterRequested } from "./production";
import { oldPlanReceiptSender, RECEIPT_SIGNAL } from "./receipt/old-plans";
import { verifyShadowSignature } from "./shadow/handler";
import {
  handleVerifiedSubscription,
  knownWorkshopEvent,
  subscriptionFailureResponse,
} from "./webhook";
import { membershipDeliveryAllowed } from "./write-policy";

const delivery = z
  .object({
    id: z.string().min(1),
    type: z.string(),
    livemode: z.boolean(),
    data: z.object({ object: z.object({ id: z.string().min(1) }).passthrough() }),
  })
  .passthrough();

const unavailable = () => Response.json({ received: false }, { status: 503 });
const invalid = () => Response.json({ received: false }, { status: 400 });
const received = () => Response.json({ received: true });

/** Use the published CourseBuilder contracts without forwarding a live
 * membership to the generic workshop/purchase handler or storing raw payloads.
 * All other subscription events are handled by the shared billing dispatcher.
 */
async function publishMembership(event: z.infer<typeof delivery>) {
  if (event.type === "checkout.session.completed") {
    const stripeEvent = checkoutSessionCompletedEvent.parse(event);
    const session = stripeEvent.data.object;
    if (session.mode !== "subscription" || session.livemode !== event.livemode) return invalid();
    const metadata = z
      .object({
        userId: z.string().optional(),
        site: z.string().optional(),
        egghead_owner: z.string().optional(),
      })
      .parse(session.metadata);
    const safeMetadata = {
      ...metadata,
      ...(hasTeamMark(session.metadata)
        ? { egghead_team_evidence: teamEvidence(event.data.object) }
        : {}),
    };
    await publishMembershipEvent(() =>
      inngest.send({
        id: membershipTopic(event.id),
        name: membershipTopic(STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT),
        data: {
          stripeEvent: {
            ...stripeEvent,
            data: {
              object: {
                ...session,
                success_url: "",
                metadata: Object.fromEntries(
                  Object.entries(safeMetadata).filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
                ),
                customer_details: { address: null, email: null, name: null },
                custom_fields: [],
              },
            },
          },
        },
      }),
    );
    reportSubscriptionReceipt("checkout-delivered", {
      reference: checkoutSupportReference(session.id),
    });
  } else if (event.type === "customer.subscription.updated") {
    const update = customerSubscriptionUpdatedEvent.parse(event);
    const routing = await decideEventOwnership({
      eventId: event.id,
      eventCreated: z.number().int().nonnegative().parse(event["created"]),
      stripeCustomerId: update.data.object.customer,
    });
    if (routing.stamp.owner !== "cb") return received();
    await publishMembershipEvent(() =>
      inngest.send({
        id: membershipTopic(event.id),
        name: membershipTopic(STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT),
        data: {
          stripeEvent: {
            id: update.id,
            object: update.object,
            type: update.type,
            data: { object: update.data.object },
          },
          routing,
        },
      }),
    );
  }
  return received();
}

/** Rails is silent from our moment on, so a receipt nobody sends is an alarm. Not without a
 * plan, because Rails still sends those, and not for zero, because nobody does. While
 * writes are off nobody looks up whose plan it is: this can be another site's payment. */
function reportUnsentReceipt(event: z.infer<typeof delivery>) {
  const created = z.number().safeParse(event["created"]);
  if (
    event.type === RECEIPT_SIGNAL &&
    created.success &&
    oldPlanReceiptSender(created.data) === "web" &&
    !invoiceWithoutPlan(event.data.object) &&
    event.data.object["amount_paid"] !== 0
  )
    reportSubscriptionAlert("receipt-not-sent", {
      stripeEventId: event.id,
      stripeInvoiceId: event.data.object.id,
      reason: "writes-blocked",
    });
}

/** Dedicated stable POST. Authenticate even while staged, before opening SQL,
 * looking up a customer or scheduling work. Never use the imported grant key.
 */
export async function handleMembershipWebhook(request: Request): Promise<Response> {
  if (isReadOnlyBeta()) return new Response(null, { status: 404 });
  const production = getEggheadRuntime() === "production";
  const secret =
    process.env[production ? "SUBSCRIPTION_STRIPE_WEBHOOK_SECRET" : "STRIPE_WEBHOOK_SECRET"];
  if (!secret) return unavailable();
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature") ?? "";
  if (!verifyShadowSignature(rawBody, signature, secret, Math.floor(Date.now() / 1000)))
    return invalid();
  let event: z.infer<typeof delivery>;
  try {
    event = delivery.parse(JSON.parse(rawBody));
  } catch {
    return invalid();
  }
  if (event.livemode !== production) return invalid();
  if (knownWorkshopEvent(event)) return received();
  if (
    ![
      "checkout.session.completed",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "customer.deleted",
    ].includes(event.type) &&
    !isBillingSignal(event)
  )
    return received();
  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    if (session["mode"] !== "subscription") return received();
    // Checkout hints only identify our own sessions. The worker re-reads the
    // Stripe customer timeline, the session, subscription and the buyer row.
    const metadata = z.object({ site: z.literal("egghead.io"), egghead_owner: z.literal("cb") });
    if (!metadata.safeParse(session["metadata"]).success) return received();
    if (
      production &&
      !z
        .object({ egghead_checkout: z.literal("membership-v1"), egghead_checkout_id: z.uuid() })
        .safeParse(session["metadata"]).success
    )
      return received();
  }
  if (production && !productionWriterRequested()) {
    // A signed CB checkout must never be lost, even if a switch was unset by mistake.
    const obj = event.data.object;
    const marked = z
      .object({ egghead_checkout: z.literal("membership-v1") })
      .safeParse(obj["metadata"]).success;
    if (event.type === "checkout.session.completed" || marked) return unavailable();
    reportUnsentReceipt(event);
    if (event.type === "charge.dispute.funds_withdrawn")
      reportSubscriptionAlert("dispute-cancel-writes-blocked", {
        stripeEventId: event.id,
        message: DISPUTE_WRITES_BLOCKED,
      });
    return Response.json({ received: true, skipped: "writer-disabled" });
  }
  try {
    if (!membershipDeliveryAllowed()) return unavailable();
    const provider = getMembershipStripeProvider();
    if (!provider) return unavailable();
    const forward = () => publishMembership(event);
    return (
      (await handleVerifiedSubscription({
        verified: event,
        rawBody,
        signature,
        provider,
        forward,
      })) ?? (await forward())
    );
  } catch (error) {
    return subscriptionFailureResponse(error, event, "membership-webhook");
  }
}
