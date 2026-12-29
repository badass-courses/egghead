import StripeProvider, { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import type { PaymentsProviderConfig } from "@coursebuilder/core/types";

import { getEggheadRuntime } from "../db/local-docker";
import { productionWriterRequested, subscriptionWriterOptions } from "../subscriptions/production";
import { getEnv } from "../env";
import { assertEggheadSubscriptionTenant } from "../subscriptions/tenant";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import { FixedMessageError, SubscriptionDataError } from "../subscriptions/alerts";
import {
  cancelDisputedSubscription,
  classifyTenantCheck,
  disputeCancelPlan,
  disputeIdOf,
  type AskBuilderToEnd,
  type DisputeCancelRequest,
} from "../subscriptions/dispute-cancel";

const TRAILING_SLASH = /\/$/;

class EggheadStripePaymentAdapter extends StripePaymentAdapter {
  // The generic SDK chooses the mode from Stripe's price, even if the product
  // is mislabeled. Only the signed-in checkout on /pricing can start a plan.
  override async createCheckoutSession(
    ...args: Parameters<StripePaymentAdapter["createCheckoutSession"]>
  ) {
    if (args[0].mode === "subscription")
      throw new FixedMessageError("Start a membership on /pricing");
    return super.createCheckoutSession(...args);
  }

  async getTenantSubscription(subscriptionId: string, catalogue?: TenantCatalogue) {
    const raw = await this.getSubscription(subscriptionId);
    await assertEggheadSubscriptionTenant(
      raw,
      async (resource, id) =>
        resource === "products"
          ? this.stripe.products.retrieve(id)
          : this.stripe.customers.retrieve(id),
      catalogue,
    );
    return raw;
  }
  async customerBelongsToEgghead(
    customerId: string,
    metadata: Record<string, string>,
    catalogue?: TenantCatalogue,
  ) {
    let matched = false;
    let hasSubscriptions = false;
    await this.stripe.subscriptions
      .list({ customer: customerId, status: "all", limit: 100 })
      .autoPagingEach(async (raw) => {
        hasSubscriptions = true;
        try {
          await assertEggheadSubscriptionTenant(
            raw,
            async (resource, id) =>
              resource === "customers" ? { metadata } : this.stripe.products.retrieve(id),
            catalogue,
          );
          matched = true;
          return false;
        } catch (error) {
          if (!(error instanceof SubscriptionDataError && error.code === "not-egghead"))
            throw error;
          return undefined;
        }
      });
    // Preserve the workshop-only deletion transport. With no subscription there
    // are no membership rows to write; an explicit foreign site still vetoes it.
    return (
      matched ||
      (!hasSubscriptions &&
        (!metadata["site"] || ["egghead", "egghead.io"].includes(metadata["site"])))
    );
  }
  async retrieveStripeEventCreatedAt(eventId: string) {
    const event = await this.stripe.events.retrieve(eventId);
    return event.created;
  }

  /** Team fulfillment verifies the paid line item; keep individual sessions off line_items. */
  async getTeamCheckoutSession(sessionId: string) {
    return this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["customer", "subscription", "line_items"],
    });
  }

  cancelDisputedSubscription(request: DisputeCancelRequest, askBuilder: AskBuilderToEnd) {
    return cancelDisputedSubscription(this.stripe, request, askBuilder);
  }

  /** The dispute's id, and which subscriptions to cancel (see dispute-cancel.ts). */
  async planDisputeCancel(input: {
    stripeEventId: string;
    objectId: string | undefined;
    stripeCustomerId: string | null;
    disputedSubscriptionId: string;
  }) {
    const disputeId = await disputeIdOf(this.stripe, input);
    // The same tenant check the customer-deleted path runs on each subscription.
    const plan = await disputeCancelPlan(this.stripe, input, (raw) =>
      classifyTenantCheck(() =>
        assertEggheadSubscriptionTenant(raw, async (resource, id) =>
          resource === "products"
            ? this.stripe.products.retrieve(id)
            : this.stripe.customers.retrieve(id),
        ),
      ),
    );
    return { disputeId, ...plan };
  }
}
export async function retrieveEggheadStripeSubscription(
  provider: PaymentsProviderConfig,
  subscriptionId: string,
  catalogue?: TenantCatalogue,
) {
  const adapter = provider.options.paymentsAdapter;
  if (!(adapter instanceof EggheadStripePaymentAdapter))
    throw new Error("Stripe is not configured.");
  return adapter.getTenantSubscription(subscriptionId, catalogue);
}

export async function stripeCustomerBelongsToEgghead(
  provider: PaymentsProviderConfig,
  customerId: string,
  metadata: Record<string, string>,
  catalogue?: TenantCatalogue,
) {
  const adapter = provider.options.paymentsAdapter;
  if (!(adapter instanceof EggheadStripePaymentAdapter))
    throw new Error("Stripe is not configured.");
  return adapter.customerBelongsToEgghead(customerId, metadata, catalogue);
}

export async function expireStripeSubscriptionCheckoutSession(
  sessionId: string,
  suppliedPaymentsAdapter?: StripePaymentAdapter,
) {
  const configuredPaymentsAdapter = getStripeProvider()?.options.paymentsAdapter;
  const paymentsAdapter = suppliedPaymentsAdapter ?? configuredPaymentsAdapter;
  if (!(paymentsAdapter instanceof StripePaymentAdapter)) {
    throw new Error("Stripe is not configured.");
  }

  const session = await paymentsAdapter.stripe.checkout.sessions.retrieve(sessionId);
  if (session.status === "complete") return "complete" as const;
  if (session.status === "expired") return "expired" as const;

  try {
    await paymentsAdapter.stripe.checkout.sessions.expire(sessionId);
    return "expired" as const;
  } catch (error) {
    const current = await paymentsAdapter.stripe.checkout.sessions.retrieve(sessionId);
    if (current.status === "complete") return "complete" as const;
    if (current.status === "expired") return "expired" as const;
    throw error;
  }
}
export async function planStripeDisputeCancel(
  provider: PaymentsProviderConfig,
  input: Parameters<EggheadStripePaymentAdapter["planDisputeCancel"]>[0],
) {
  const paymentsAdapter = provider.options.paymentsAdapter;
  if (!(paymentsAdapter instanceof EggheadStripePaymentAdapter))
    throw new Error("Stripe is not configured.");
  return paymentsAdapter.planDisputeCancel(input);
}

/** CB's immediate cancel for a disputed subscription it owns (see dispute-cancel.ts). */
export async function cancelDisputedStripeSubscription(
  provider: PaymentsProviderConfig,
  request: DisputeCancelRequest,
) {
  const paymentsAdapter = provider.options.paymentsAdapter;
  if (!(paymentsAdapter instanceof EggheadStripePaymentAdapter))
    throw new Error("Stripe is not configured.");
  const { endDisputedPlan } = await import("../subscriptions/builder-payments");
  return paymentsAdapter.cancelDisputedSubscription(request, endDisputedPlan);
}

export async function retrieveStripeEventCreatedAt(
  provider: PaymentsProviderConfig,
  eventId: string,
) {
  const paymentsAdapter = provider.options.paymentsAdapter;
  if (!(paymentsAdapter instanceof EggheadStripePaymentAdapter)) {
    throw new Error("Stripe is not configured.");
  }

  return paymentsAdapter.retrieveStripeEventCreatedAt(eventId);
}

/** Retrieve a team checkout session with line_items expanded without widening individual reads. */
export async function retrieveTeamCheckoutSession(
  provider: PaymentsProviderConfig,
  sessionId: string,
) {
  const paymentsAdapter = provider.options.paymentsAdapter;
  if (!(paymentsAdapter instanceof EggheadStripePaymentAdapter)) {
    throw new Error("Stripe is not configured.");
  }

  return paymentsAdapter.getTeamCheckoutSession(sessionId);
}

export function getSiteUrl() {
  const configuredUrl = getEnv("NEXT_PUBLIC_APP_URL");
  if (getEggheadRuntime() === "production") {
    if (
      !configuredUrl ||
      !URL.canParse(configuredUrl) ||
      new URL(configuredUrl).protocol !== "https:"
    ) {
      throw new Error("Production Stripe checkout requires an HTTPS NEXT_PUBLIC_APP_URL.");
    }
  }
  return (configuredUrl ?? "http://localhost:3008").replace(TRAILING_SLASH, "");
}

// Keep the restricted membership reader's expansions separate from purchases.
export class MembershipStripePaymentAdapter extends EggheadStripePaymentAdapter {
  override async getCheckoutSession(sessionId: string) {
    return this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["customer", "subscription"],
    });
  }
}

export function getStripeProvider() {
  return configuredProvider(getEnv("STRIPE_SECRET_TOKEN"), getEnv("STRIPE_WEBHOOK_SECRET"));
}

/** Keep the live membership key out of generic checkout and workshop sales. Only a sold
 * workshop's invoice reads with it, through its own reader (workshops/invoice-reader.ts). */
export function getMembershipStripeProvider() {
  if (!productionWriterRequested()) return getStripeProvider();
  subscriptionWriterOptions();
  return configuredProvider(
    process.env["SUBSCRIPTION_STRIPE_READ_KEY"],
    process.env["SUBSCRIPTION_STRIPE_WEBHOOK_SECRET"],
    MembershipStripePaymentAdapter,
  );
}

function configuredProvider(
  stripeToken: string | undefined,
  stripeWebhookSecret: string | undefined,
  Adapter = EggheadStripePaymentAdapter,
) {
  if (!stripeToken || !stripeWebhookSecret) {
    return null;
  }

  const siteUrl = getSiteUrl();

  return StripeProvider({
    errorRedirectUrl: `${siteUrl}/pricing?error=checkout`,
    baseSuccessUrl: siteUrl,
    cancelUrl: `${siteUrl}/pricing`,
    paymentsAdapter: new Adapter({
      stripeToken,
      stripeWebhookSecret,
    }),
  });
}
