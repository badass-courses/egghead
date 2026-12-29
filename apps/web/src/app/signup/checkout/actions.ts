"use server";

import { teamAction } from "../../pricing/team-action";
import { discountCountry } from "../../../subscriptions/discount-pricing";
import { postedDiscount } from "../../../subscriptions/pricing-discounts";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentUser } from "../../../coursebuilder/current-user";
import { getSiteUrl } from "../../../coursebuilder/stripe-provider";
import { getEggheadRuntime } from "../../../db/local-docker";
import { isEggheadFreeMode } from "../../../free-mode";
import {
  membershipCheckoutOrigin,
  subscriptionCheckoutReady,
} from "../../../subscriptions/configuration";
import { discountQuery } from "@egghead/core/membership-offer";
import {
  individualPlan,
  individualPricing,
  postedReturn,
} from "../../../subscriptions/individual-pricing";
import { returnQuery } from "@egghead/core/content-return";
import {
  continueSignupCheckout,
  type SignupCheckoutOutcome,
} from "../../../signup/native-signup-checkout";
import { runtimeSignupCheckoutDeps } from "../../../signup/native-signup-checkout-runtime";
import { SIGNUP_CHECK_EMAIL_PATH } from "../../../signup/native-signup-defer";
import { isNativeSignupEnabled } from "../../../signup/signup-route";
import { startSignupQuote } from "../../../signup/signup-discount";

const SIGNUP_CHECKOUT_FAILURE =
  "[signup] Native signup checkout failed alert=signup-checkout-failed";

/** The continue-to-checkout POST. The link token is the only identity; the
 * email stays on the server. Flag off or sales paused returns to pricing
 * without reading the token.
 */
export async function continueNativeSignupCheckout(formData: FormData) {
  if (isEggheadFreeMode()) redirect("/courses");
  if (formData.has("orderKey") || formData.getAll("checkout").includes("team"))
    await teamAction(formData, "guest");
  const plan = individualPlan(formData.get("plan"));
  const returnTo = postedReturn(formData);
  // A pause refuses the click before any data access.
  if (!subscriptionCheckoutReady()) redirect(individualPricing(plan, "start", returnTo));
  const requestHeaders = await headers();
  // Only for the address they land on. The link itself says what they pay.
  const kept = discountQuery(
    await postedDiscount(formData, "keptDiscount", plan, discountCountry(requestHeaders)),
  );
  const pricing = individualPricing(plan, "start", returnTo) + kept;
  if (!isNativeSignupEnabled(process.env)) redirect(pricing);
  const user = await getCurrentUser();
  if (user?.id) redirect(pricing);
  const priceId = formData.get("priceId");
  if (typeof priceId !== "string") redirect(`${pricing}&error=invalid-product`);
  const origin = membershipCheckoutOrigin(
    process.env["NEXT_PUBLIC_APP_URL"] ?? process.env["COURSEBUILDER_URL"],
    requestHeaders.get("origin"),
    getEggheadRuntime(),
  );
  let outcome: SignupCheckoutOutcome;
  try {
    outcome = await continueSignupCheckout(
      {
        linkToken: formData.get("t"),
        // Only a link that lost its offer reads this (reissueLostOffer).
        offer: () => startSignupQuote(formData, plan, requestHeaders),
        returnTo,
        selection: {
          priceId,
          quotedCents: formData.get("quotedCents"),
          plan,
          origin,
          discountCountry: discountCountry(requestHeaders),
          country:
            requestHeaders.get("x-vercel-ip-country") ?? requestHeaders.get("cf-ipcountry") ?? "US",
        },
      },
      runtimeSignupCheckoutDeps(getSiteUrl()),
    );
  } catch {
    // One fixed line: no error detail beside it (the signup alarm fence).
    console.error(SIGNUP_CHECKOUT_FAILURE);
    redirect(`${pricing}&error=checkout`);
  }
  if (outcome.kind === "redirect") redirect(outcome.url);
  if (outcome.kind === "link_invalid")
    redirect(
      "/signup/checkout?expired=1" + (plan ? `&plan=${plan}` : "") + kept + returnQuery(returnTo),
    );
  if (outcome.kind === "check_email") redirect(SIGNUP_CHECK_EMAIL_PATH);
  if (outcome.reason === "debit-balance") redirect("/checkout/support");
  if (outcome.reason === "already-paid") redirect("/signup/thanks");
  redirect(`${pricing}&error=${outcome.reason}`);
}
