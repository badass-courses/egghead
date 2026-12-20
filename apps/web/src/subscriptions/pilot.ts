import { isMembershipCustomer, membershipDestination } from "@egghead/core/membership-offer";
export { isMembershipCustomer } from "@egghead/core/membership-offer";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { builderPortal } from "./builder-payments";
import { productionWriterRequested } from "./production";
import { FixedMessageError } from "./alerts";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";

type StripeClient = StripePaymentAdapter["stripe"];

export function isIndividualSelection(offer: unknown, seats: unknown) {
  return offer === "individual" && seats === 1;
}

/** Stripe list is current but case-sensitive. Search additionally finds old
 * mixed-case spellings. Never reuse a result as proof of identity or ownership.
 */
export async function hasOverlappingBilling(
  stripe: StripeClient,
  email: string,
  customerId?: string,
  paidSubscriptionId?: string,
) {
  const ids = new Set<string>();
  if (customerId) ids.add(customerId);
  const normalized = email.trim().toLowerCase();
  const exact = [...new Set([email, normalized])];
  const pages = await Promise.all(
    exact.map((value) => stripe.customers.list({ email: value, limit: 25 })),
  );
  for (const page of pages) {
    if (page.has_more) return true;
    for (const customer of page.data) ids.add(customer.id);
  }
  const match = await stripe.customers.search({
    query: `email:${JSON.stringify(normalized)}`,
    limit: 25,
  });
  if (match.has_more) return true;
  for (const customer of match.data) ids.add(customer.id);
  // Very large histories and incomplete reads require review before checkout.
  if (ids.size > 10) return true;
  const histories = await Promise.all(
    Array.from(ids, async (customer) => ({
      customer,
      page: await stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
    })),
  );
  let foundPurchase = false;
  for (const { customer, page } of histories) {
    if (page.has_more) return true;
    for (const sub of page.data) {
      if (
        paidSubscriptionId &&
        customer === customerId &&
        sub.id === paidSubscriptionId &&
        sub.customer === customerId &&
        !foundPurchase
      ) {
        foundPurchase = true;
        continue;
      }
      // Incomplete, expired attempts never became memberships. A former
      // subscriber with a canceled plan still uses the existing sales path.
      if (sub.status === "incomplete_expired") continue;
      if (
        customer === customerId ||
        sub.items.has_more ||
        sub.items.data.length === 0 ||
        sub.metadata["site"] === "egghead.io" ||
        sub.metadata["site"] === "egghead" ||
        sub.items.data.some((item) => isEggheadSubscription({ items: { data: [item] } }, {}))
      )
        return true;
    }
  }
  // Stripe list can lag a just-completed checkout. Retry the read rather
  // than treating a missing purchase as evidence of no other billing.
  if (paidSubscriptionId && !foundPurchase)
    throw new FixedMessageError("Membership payment not visible yet");
  return false;
}

const disabled = z.object({ enabled: z.literal(false) });
const portalSettings = z.object({
  id: z.string(),
  active: z.literal(true),
  livemode: z.literal(true),
  is_default: z.literal(false),
  default_return_url: z.string(),
  metadata: z.object({ egghead_portal: z.string() }),
  features: z.object({
    subscription_cancel: z.object({
      enabled: z.literal(true),
      mode: z.literal("at_period_end"),
      proration_behavior: z.literal("none"),
    }),
    payment_method_update: z.object({ enabled: z.literal(true) }),
    subscription_update: disabled,
    customer_update: disabled,
    invoice_history: disabled,
  }),
});

export async function membershipPortalConfiguration(stripe: StripeClient) {
  const id = process.env["SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION"];
  const destination = membershipDestination(process.env["NEXT_PUBLIC_APP_URL"]);
  if (!id || !destination) throw new FixedMessageError("Membership portal is not configured");
  const config = portalSettings.safeParse(await stripe.billingPortal.configurations.retrieve(id));
  if (
    !config.success ||
    config.data.id !== id ||
    config.data.default_return_url !== destination.profile ||
    config.data.metadata.egghead_portal !== destination.portalLabel
  )
    throw new FixedMessageError("Unsafe membership portal configuration");
  return { configuration: id, returnUrl: destination.profile };
}

export async function membershipPortal(
  stripe: StripeClient,
  customerId: string,
  subscriptionId: string,
  userId: string,
  flow?: PortalFlow,
) {
  const record = await stripe.customers.retrieve(customerId);
  if (
    record.deleted ||
    !record.livemode ||
    record.id !== customerId ||
    !isMembershipCustomer(record.metadata, userId)
  )
    return null;
  const history = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 100,
  });
  if (
    history.has_more ||
    !history.data.length ||
    !history.data.some((row) => row.id === subscriptionId) ||
    !history.data.every(
      (row) =>
        row.customer === customerId &&
        row.livemode &&
        row.metadata["userId"] === userId &&
        row.metadata["productId"] === "egghead-pro" &&
        z.uuid().safeParse(row.metadata["egghead_checkout_id"]).success &&
        row.metadata["egghead_checkout"] === "membership-v1" &&
        row.metadata["egghead_owner"] === "cb" &&
        row.metadata["site"] === "egghead.io" &&
        (row.id === subscriptionId ||
          row.status === "canceled" ||
          row.status === "incomplete_expired"),
    )
  )
    return null;
  const { configuration, returnUrl } = await membershipPortalConfiguration(stripe);
  if (productionWriterRequested())
    return builderPortal({
      action: "portal",
      customerId,
      subscriptionId,
      userId,
      ...(flow ? { flow } : {}),
    });
  return openPortalSession(stripe, { customerId, subscriptionId, flow }, configuration, returnUrl);
}

/** Stripe's portal hides cancel on a past_due subscription while it can still take a
 * payment, whatever the configuration says. The `cancel` flow is the
 * subscription_cancel deep link, which always offers cancel (at period end, as
 * the configuration sets). */
export type PortalFlow = "cancel" | undefined;

export function portalFlowData(subscriptionId: string, flow: PortalFlow, returnUrl: string) {
  return flow === "cancel"
    ? {
        flow_data: {
          type: "subscription_cancel" as const,
          subscription_cancel: { subscription: subscriptionId },
          after_completion: { type: "redirect" as const, redirect: { return_url: returnUrl } },
        },
      }
    : {};
}

export async function openPortalSession(
  stripe: StripeClient,
  input: { customerId: string; subscriptionId: string; flow?: PortalFlow },
  configuration: string | undefined,
  returnUrl: string,
) {
  const session = await stripe.billingPortal.sessions.create({
    customer: input.customerId,
    ...(configuration ? { configuration } : {}),
    return_url: returnUrl,
    ...portalFlowData(input.subscriptionId, input.flow, returnUrl),
  });
  const configured =
    typeof session.configuration === "string" ? session.configuration : session.configuration?.id;
  // The pinned pilot profile is live; the unconfigured fallback is the test path.
  return (configuration === undefined || session.livemode) &&
    session.customer === input.customerId &&
    (configuration === undefined || configured === configuration) &&
    new URL(session.url).origin === "https://billing.stripe.com" &&
    (input.flow === "cancel"
      ? session.flow?.type === "subscription_cancel" &&
        session.flow.subscription_cancel?.subscription === input.subscriptionId
      : session.flow == null)
    ? session.url
    : null;
}
