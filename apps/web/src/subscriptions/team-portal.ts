import { randomUUID } from "node:crypto";
import { isMembershipCustomer } from "@egghead/core/membership-offer";
import { checkedTeamQuote, matchesTeamVolumePrice, teamOrderKey } from "@egghead/core/team-offer";
import { z } from "zod";
import { getSiteUrl } from "../coursebuilder/stripe-provider";
import { getStripeMembershipForUser } from "./billing";
import { getSubscriptionStore } from "./store";
import { normalizeStripeBillingSnapshot } from "./stripe-billing";
import type { OwnedTeamSubscription } from "./team";
import { getStripeSubscriptionCurrentPeriodEnd } from "./stripe";
import { signedTeamStamp } from "./team-fulfillment";
import { assertTeamWritesAllowed } from "./write-policy";
import { productionWriterRequested } from "./production";

const off = z.object({ enabled: z.literal(false) });
// The published adapter predates adjustable_quantity. Check the expanded API response.
function safeTeamConfiguration(
  raw: unknown,
  id: string,
  product: string,
  price: string,
  returnUrl: string,
) {
  return z
    .object({
      id: z.literal(id),
      active: z.literal(true),
      livemode: z.literal(false),
      is_default: z.literal(false),
      default_return_url: z.literal(returnUrl),
      metadata: z.object({ egghead_portal: z.literal("team-quantity-v1") }),
      login_page: z.object({ enabled: z.literal(false) }),
      features: z
        .object({
          payment_method_update: z.object({ enabled: z.literal(true) }),
          customer_update: off,
          subscription_cancel: off,
          invoice_history: off,
          subscription_update: z.object({
            enabled: z.literal(true),
            default_allowed_updates: z.tuple([z.literal("quantity")]),
            proration_behavior: z.literal("always_invoice"),
            billing_cycle_anchor: z.literal("unchanged"),
            schedule_at_period_end: z.object({ conditions: z.tuple([]) }),
            products: z.tuple([
              z.object({
                product: z.literal(product),
                prices: z.tuple([z.literal(price)]),
                adjustable_quantity: z.object({
                  enabled: z.literal(true),
                  minimum: z.literal(2),
                  maximum: z.literal(100),
                }),
              }),
            ]),
          }),
        })
        .catchall(off),
    })
    .safeParse(raw).success;
}

function teamPortalConfigured(team: OwnedTeamSubscription) {
  return (
    team.signedTestTeam &&
    !productionWriterRequested() &&
    Boolean(process.env["EGGHEAD_TEAM_PORTAL_CONFIGURATION"])
  );
}

type BillingTeam = Pick<
  OwnedTeamSubscription,
  "id" | "ownerId" | "stripeSubscriptionId" | "signedTestTeam"
>;
async function readTeam(team: BillingTeam) {
  assertTeamWritesAllowed();
  if (!team.signedTestTeam || productionWriterRequested()) return null;
  const observedAt = Date.now();
  const membership = await getStripeMembershipForUser(team.ownerId, team.id);
  if (!membership) return null;
  const {
    stripeSubscription: sub,
    fields,
    paymentsAdapter: { stripe },
  } = membership;
  const receipt = z
    .object({ version: z.literal(1), origin: z.literal("signed"), quote: z.unknown() })
    .parse(fields?.["teamCheckout"]);
  const quote = checkedTeamQuote(receipt.quote);
  const stamp = signedTeamStamp.parse(sub.metadata);
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const item = sub.items.data[0];
  if (
    !quote ||
    quote.mode !== "test" ||
    fields?.["teamActivated"] !== true ||
    fields["handover"] !== undefined ||
    fields["ownerId"] !== team.ownerId ||
    membership.productId !== quote.product ||
    stamp.organizationId !== membership.organizationId ||
    stamp.userId !== team.ownerId ||
    stamp.orderKey !== teamOrderKey(quote) ||
    stamp.country !== quote.country ||
    stamp.priceId !== quote.localPrice ||
    stamp.quantity !== String(quote.quantity) ||
    stamp.stripePriceId !== quote.pinnedPrice ||
    sub.id !== team.stripeSubscriptionId ||
    sub.livemode ||
    !item ||
    sub.items.has_more ||
    sub.items.data.length !== 1 ||
    item.price.id !== quote.pinnedPrice ||
    !item.quantity ||
    !(await getSubscriptionStore().owns({ subscriptionId: team.id }))
  )
    return null;
  const record = await stripe.customers.retrieve(customer);
  if (
    record.deleted ||
    record.id !== customer ||
    record.livemode ||
    !isMembershipCustomer(record.metadata, team.ownerId) ||
    "signup" in record.metadata ||
    "signup_intent_id" in record.metadata ||
    "organizationId" in record.metadata ||
    "client_id" in record.metadata ||
    "egghead_discount" in record.metadata
  )
    return null;
  return { stripe, sub, customer, quote, item, observedAt };
}

export async function refreshTeamBilling(team: BillingTeam) {
  return (await observeTeamBilling(team)) !== null;
}

export async function verifyTeamRevision(team: BillingTeam) {
  return (await observeTeamBilling(team))?.revision;
}

async function observeTeamBilling(team: BillingTeam) {
  try {
    const current = await readTeam(team);
    if (!current) return null;
    const snapshot = normalizeStripeBillingSnapshot(current.sub, {
      id: randomUUID(),
      kind: "subscription_update",
      createdAt: 0,
      observedAt: current.observedAt,
    });
    const result = await getSubscriptionStore().reconcile(
      snapshot,
      { owner: "cb", stripeCustomerId: current.customer },
      { id: team.id, ownerId: team.ownerId },
    );
    if (result.status === "applied") return { revision: snapshot.event.id };
    return result.status === "unchanged" ? { revision: undefined } : null;
  } catch {
    return null;
  }
}

export async function teamPortal(team: OwnedTeamSubscription, open: boolean) {
  try {
    const configuration = process.env["EGGHEAD_TEAM_PORTAL_CONFIGURATION"];
    if (!configuration || !teamPortalConfigured(team)) return null;
    const current = await readTeam(team);
    if (!current) return null;
    const { stripe, sub, customer, quote, item } = current;
    const returnUrl = new URL("/team?billing=return", getSiteUrl());
    if (
      !["localhost", "127.0.0.1"].includes(returnUrl.hostname) ||
      sub.status !== "active" ||
      (getStripeSubscriptionCurrentPeriodEnd(sub) ?? 0) * 1000 <= Date.now() ||
      sub.schedule ||
      sub.pending_update ||
      sub.cancel_at ||
      sub.cancel_at_period_end ||
      sub.pause_collection ||
      sub.collection_method !== "charge_automatically" ||
      sub.application ||
      sub.on_behalf_of ||
      sub.transfer_data
    )
      return null;
    const [history, price, config] = await Promise.all([
      stripe.subscriptions.list({ customer, status: "all", limit: 2 }),
      stripe.prices.retrieve(quote.pinnedPrice, { expand: ["tiers"] }),
      stripe.billingPortal.configurations.retrieve(configuration, {
        expand: ["features.subscription_update.products"],
      }),
    ]);
    const product = item.price.product;
    if (
      history.has_more ||
      history.data.length !== 1 ||
      history.data[0]?.id !== sub.id ||
      history.data[0].customer !== customer ||
      history.data[0].livemode ||
      typeof product !== "string" ||
      !matchesTeamVolumePrice(price, quote, product) ||
      !safeTeamConfiguration(config, configuration, product, price.id, returnUrl.href)
    )
      return null;
    if (!open) return true;
    const session = await stripe.billingPortal.sessions.create({
      configuration,
      customer,
      return_url: returnUrl.href,
      flow_data: {
        type: "subscription_update",
        subscription_update: { subscription: sub.id },
        after_completion: { type: "redirect", redirect: { return_url: returnUrl.href } },
      },
    });
    return !session.livemode &&
      session.customer === customer &&
      session.configuration === configuration &&
      session.flow?.type === "subscription_update" &&
      session.flow.subscription_update?.subscription === sub.id &&
      new URL(session.url).origin === "https://billing.stripe.com"
      ? session.url
      : null;
  } catch {
    return null;
  }
}
