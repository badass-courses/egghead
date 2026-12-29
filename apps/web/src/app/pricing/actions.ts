"use server";

import { teamAction } from "./team-action";
import { teamEntryReady } from "../../subscriptions/team-review";
import { startSignupQuote } from "../../signup/signup-discount";
import { discountCountry } from "../../subscriptions/discount-pricing";
import { postedDiscount } from "../../subscriptions/pricing-discounts";
import { headers } from "next/headers";
import { isEggheadFreeMode } from "../../free-mode";
import { redirect } from "next/navigation";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { safeErrorSummary } from "../../subscriptions/alerts";
import { createMembershipCheckout } from "../../subscriptions/checkout";
import { subscriptionCheckoutReady } from "../../subscriptions/configuration";
import { parseCheckoutSelection } from "../../subscriptions/checkout-selection";
import { discountQuery } from "@egghead/core/membership-offer";
import {
  individualPlan,
  individualPricing,
  individualSignIn,
  postedReturn,
} from "../../subscriptions/individual-pricing";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { getSiteUrl } from "../../coursebuilder/stripe-provider";
import {
  SIGNUP_CHECK_EMAIL_PATH,
  acceptSignupStart,
  deferSignupStart,
} from "../../signup/native-signup-defer";
import {
  nativeSignupStartAvailable,
  runtimeSignupStartDeps,
} from "../../signup/native-signup-runtime";

export async function startSubscriptionCheckout(formData: FormData) {
  if (isEggheadFreeMode()) redirect("/courses");
  if (formData.has("orderKey") || formData.getAll("checkout").includes("team"))
    await teamAction(formData, "signed");
  const offer = formData.get("checkout");
  const returnTo = postedReturn(formData);
  // A submitted form may predate a pause. Refuse the pilot action before
  // auth, data access or a provider call, including on an empty preview.
  if (offer === "individual" && !subscriptionCheckoutReady())
    redirect(individualPricing(null, "start", returnTo));
  const requestHeaders = await headers();
  // Only the configured deployment can accept its checkout form. A request
  // header may veto a sale, never choose the destination.
  if (
    offer === "individual" &&
    process.env["EGGHEAD_RUNTIME"] === "production" &&
    `https://${requestHeaders.get("host")}` !== process.env["NEXT_PUBLIC_APP_URL"]
  )
    redirect(individualPricing(null, "start", returnTo));
  const priceId = formData.get("priceId");
  const plan =
    typeof priceId === "string" && priceId.startsWith("egghead-pro-")
      ? individualPlan(priceId.slice("egghead-pro-".length))
      : null;
  const kept =
    offer === "individual"
      ? await postedDiscount(formData, "discountSelection", plan, discountCountry(requestHeaders))
      : undefined;
  const pricing =
    offer === "individual" || returnTo
      ? individualPricing(plan, "start", returnTo) + discountQuery(kept)
      : "/pricing";
  const failureUrl = `${pricing}${pricing.includes("?") ? "&" : "?"}error=`;
  const user = await getCurrentUser();
  if (!user?.id)
    redirect(
      offer === "individual"
        ? individualSignIn(plan, "resume", returnTo, kept)
        : "/login?callbackUrl=/pricing",
    );
  if (!user.email) redirect(failureUrl + "missing-email");
  const parsed = parseCheckoutSelection(formData);
  if (parsed.status === "invalid") redirect(failureUrl + parsed.error);
  if (parsed.selection.quantity !== 1 && teamEntryReady())
    redirect("/pricing?checkout=team&error=invalid-seats");
  const selections = formData.getAll("discountSelection");
  const keys = formData.getAll("discountKey");
  const discounted = selections.length > 0 || keys.length > 0;
  if (
    discounted &&
    (selections.length !== 1 || keys.length !== 1 || formData.getAll("quotedCents").length !== 1)
  )
    redirect(failureUrl + "invalid-product");
  let result: Awaited<ReturnType<typeof createMembershipCheckout>>;
  try {
    result = await createMembershipCheckout({
      ...parsed.selection,
      ...(returnTo ? { returnTo } : {}),
      offer,
      ...(discounted ? { discount: { selection: selections[0], key: keys[0] } } : {}),
      quotedCents: formData.get("quotedCents"),
      user: { id: user.id, email: user.email },
      requestOrigin: requestHeaders.get("origin"),
      country: discounted
        ? discountCountry(requestHeaders)
        : (requestHeaders.get("x-vercel-ip-country") ?? requestHeaders.get("cf-ipcountry") ?? "US"),
    });
  } catch (error) {
    if (error instanceof ErasureSentinelRefusal) redirect("/checkout/support");
    // Log what failed without customer data, then send the buyer back to pricing.
    console.error("Subscription checkout could not start", safeErrorSummary(error));
    redirect(failureUrl + "checkout");
  }
  if (result.status === "refused") {
    if (result.reason === "contact-support") redirect("/checkout/support");
    if (result.reason === "already-covered") redirect(returnTo ?? "/courses");
    // The pricing page says what stands in the way: access they have, or a payment problem.
    if (result.reason === "existing") redirect(pricing);
    redirect(failureUrl + result.reason);
  }
  redirect(result.url);
}

/** Signed-out individual start (CB signup slice 2, EGGHEAD_NATIVE_SIGNUP_ENABLED).
 * Every confirmed email gets the same redirect; the route, token and email are
 * chosen after the response. The flag off keeps today's sign-in handoff.
 */
export async function startNativeSignup(formData: FormData) {
  if (isEggheadFreeMode()) redirect("/courses");
  if (formData.has("orderKey") || formData.getAll("checkout").includes("team"))
    await teamAction(formData, "email");
  const plan = individualPlan(formData.get("plan"));
  const returnTo = postedReturn(formData);
  // A pause refuses a submitted form before any data access.
  if (!subscriptionCheckoutReady()) redirect(individualPricing(plan, "start", returnTo));
  const requestHeaders = await headers();
  const kept = await postedDiscount(
    formData,
    "discountSelection",
    plan,
    discountCountry(requestHeaders),
  );
  const pricing = individualPricing(plan, "start", returnTo) + discountQuery(kept);
  if (!nativeSignupStartAvailable(process.env))
    redirect(individualSignIn(plan, "start", returnTo, kept));
  const user = await getCurrentUser();
  if (user?.id) redirect(pricing);
  const accepted = acceptSignupStart(formData);
  if (!accepted.ok) redirect(`${pricing}&error=${accepted.error}`);
  const quote = await startSignupQuote(formData, plan, requestHeaders);
  if (quote === "changed") redirect(pricing + "&error=offer-changed");
  await deferSignupStart(
    {
      emailNormalized: accepted.emailNormalized,
      press: accepted.press,
      plan,
      returnTo,
      origin: getSiteUrl(),
      ...(quote ? { quote } : {}),
    },
    runtimeSignupStartDeps,
  );
  redirect(SIGNUP_CHECK_EMAIL_PATH);
}
