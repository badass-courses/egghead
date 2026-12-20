import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { quoteTeam, teamOrderKey, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { completedSubscriptionCheckout } from "./subscription-checkout-fixture";
import { proFixturePrice } from "./subscription-pro-fixture";
import { teamEvidence } from "../apps/web/src/subscriptions/team-fulfillment";

export function testQuote(interval: TeamQuoteV1["interval"], quantity: number) {
  const quote = quoteTeam(
    { interval, quantity },
    { country: "US", pinnedPrice: proFixturePrice(interval).id, mode: "test" },
  );
  assert.ok(quote);
  return quote;
}

export function paidTeam(
  quote: TeamQuoteV1,
  actor?: { userId: string; organizationId: string },
  checkoutId: string = randomUUID(),
  email = "synthetic@example.invalid",
  key: string = randomUUID(),
) {
  const livemode = quote.mode === "live";
  const price = { ...proFixturePrice(quote.interval), id: quote.pinnedPrice, livemode };
  const metadata = {
    site: quote.site,
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_checkout_id: checkoutId,
    country: quote.country,
    productId: quote.product,
    priceId: quote.localPrice,
    stripePriceId: quote.pinnedPrice,
    bulk: "true",
    egghead_team: "team-volume-v1",
    quantity: String(quote.quantity),
    orderKey: teamOrderKey(quote),
    ...(actor ?? { signup: "native", signup_intent_id: checkoutId }),
  };
  const customer = {
    id: "cus_" + key,
    email,
    livemode,
    metadata: actor
      ? membershipCustomerMetadata(actor.userId)
      : signupGuestCustomerMetadata(checkoutId),
  };
  const start = Math.floor(Date.now() / 1000);
  const end = start + 30 * 86400;
  const { quantity, totalCents: amount } = quote;
  const amounts = { amount_subtotal: amount, amount_total: amount, currency: "usd" };
  const item = { price, quantity, current_period_end: end };
  const subscription = {
    id: "sub_" + key,
    customer: customer.id,
    metadata: { ...metadata },
    livemode,
    status: "active",
    created: start,
    items: { has_more: false, data: [item] },
  };
  const invoice = {
    id: "in_" + key,
    subscription: subscription.id,
    customer: customer.id,
    livemode,
    status: "paid",
    billing_reason: "subscription_create",
    currency: "usd",
    amount_paid: amount,
    amount_remaining: 0,
    total: amount,
    subtotal: amount,
    lines: {
      has_more: false,
      data: [{ amount, currency: "usd", quantity, price, period: { start, end } }],
    },
  };
  const line = { ...amounts, price, quantity, amount_discount: 0 };
  const session = {
    ...completedSubscriptionCheckout.data.object,
    ...amounts,
    id: (livemode ? "cs_live_" : "cs_") + key,
    livemode,
    customer: customer.id,
    subscription: subscription.id,
    metadata,
    created: start,
    invoice: invoice.id,
    client_reference_id: actor?.userId ?? checkoutId,
    payment_method_types: ["card"],
  };
  const expanded = {
    ...session,
    customer,
    subscription,
    invoice,
    line_items: { has_more: false, data: [line] },
  };
  const signed = { ...session, metadata: { egghead_team_evidence: teamEvidence(session) } };
  const event = {
    ...completedSubscriptionCheckout,
    id: "evt_" + key,
    created: start,
    data: { object: session },
  };
  const snapshot = {
    stripeSubscriptionId: subscription.id,
    stripeCustomerId: customer.id,
    status: "active",
    initialKind: "team",
    seats: quantity,
    seatsReported: true,
    currentPeriodEnd: end,
    event: { id: event.id, kind: "checkout", createdAt: start, observedAt: Date.now() },
  } as const;
  return {
    signed,
    expanded,
    snapshot,
    session,
    invoice,
    line,
    item,
    event,
    customer,
    subscription,
    quote,
  };
}
