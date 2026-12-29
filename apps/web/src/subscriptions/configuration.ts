import { membershipDestination } from "@egghead/core/membership-offer";
import { PRO_PRODUCT } from "./public-offer";
import type { EggheadRuntime } from "../db/local-docker";
import { productionSalesConfigured, productionWriterRequested } from "./production";
import { FixedMessageError } from "./alerts";

type MembershipEnvironment = Record<string, string | undefined>;

/** Sales can pause without disabling reconciliation for already purchased access. */
export function subscriptionCheckoutEnabled(env: MembershipEnvironment = process.env) {
  return env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"] === "1";
}

/** Local price preview can run without delivery. Taking a payment cannot. */
export function subscriptionCheckoutReady(env: MembershipEnvironment = process.env) {
  const runtime = (env["EGGHEAD_RUNTIME"] ?? "local").trim().toLowerCase();
  if (runtime === "production")
    return subscriptionCheckoutEnabled(env) && productionSalesConfigured(env);
  return (
    runtime === "local" &&
    !env["VERCEL_ENV"] &&
    env["VERCEL"] !== "1" &&
    subscriptionCheckoutEnabled(env) &&
    Boolean(env["STRIPE_WEBHOOK_SECRET"]?.trim()) &&
    Boolean(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]?.trim())
  );
}

/** The explicit local preview is separate from normal test/live Stripe configuration. */
export function membershipConfiguration(env: MembershipEnvironment) {
  const runtime = (env["EGGHEAD_RUNTIME"] ?? "local").trim().toLowerCase();
  const localPreview =
    env["EGGHEAD_LOCAL_MEMBERSHIP"] === "true" &&
    env["NODE_ENV"] !== "production" &&
    runtime === "local";
  const dedicated = productionWriterRequested(env);
  const token = env[dedicated ? "SUBSCRIPTION_STRIPE_READ_KEY" : "STRIPE_SECRET_TOKEN"];
  const webhookSecret =
    env[dedicated ? "SUBSCRIPTION_STRIPE_WEBHOOK_SECRET" : "STRIPE_WEBHOOK_SECRET"];
  const productId = localPreview
    ? env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] === PRO_PRODUCT
      ? PRO_PRODUCT
      : "local-multiple-price-membership"
    : env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"]?.trim();
  if (!token || (!localPreview && !webhookSecret)) return null;
  if (
    runtime === "production" &&
    (!env["INNGEST_EVENT_KEY"] ||
      !env["INNGEST_SIGNING_KEY"] ||
      !env["NEXT_PUBLIC_APP_URL"] ||
      !URL.canParse(env["NEXT_PUBLIC_APP_URL"]) ||
      new URL(env["NEXT_PUBLIC_APP_URL"]).protocol !== "https:")
  ) {
    return null;
  }
  const live = token.startsWith("sk_live_") || token.startsWith("rk_live_");
  const test = token.startsWith("sk_test_") || token.startsWith("rk_test_");
  if (!live && !test) throw new FixedMessageError("A Stripe secret or restricted key is required");
  if (localPreview && !test)
    throw new FixedMessageError("Local membership preview requires a Stripe test secret key");
  return {
    productId,
    token,
    webhookSecret: webhookSecret ?? "local-unused-webhook-secret",
    live,
    localPreview,
  };
}

export function membershipCheckoutOrigin(
  configuredUrl: string | undefined,
  requestOrigin: string | null,
  runtime: EggheadRuntime,
) {
  if (
    runtime === "local" &&
    requestOrigin !== null &&
    /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(requestOrigin)
  )
    return requestOrigin;
  if (!configuredUrl)
    throw new FixedMessageError("NEXT_PUBLIC_APP_URL is required for membership checkout");
  const destination = membershipDestination(configuredUrl);
  if (runtime === "beta" || !destination || destination.origin !== requestOrigin)
    throw new FixedMessageError("Invalid checkout origin");
  return destination.origin;
}
