"use server";

import { headers } from "next/headers";
import { isEggheadFreeMode } from "../../free-mode";
import { redirect } from "next/navigation";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { safeErrorSummary } from "../../subscriptions/alerts";
import { createMembershipCheckout } from "../../subscriptions/checkout";
import { subscriptionCheckoutReady } from "../../subscriptions/configuration";
import { parseCheckoutSelection } from "../../subscriptions/checkout-selection";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";

export async function startSubscriptionCheckout(formData: FormData) {
  if (isEggheadFreeMode()) redirect("/courses");
  const offer = formData.get("checkout");
  const pricing = offer === "individual" ? "/pricing?checkout=individual" : "/pricing";
  const failureUrl = offer === "individual" ? pricing + "&error=" : pricing + "?error=";
  // A submitted form may predate a pause. Refuse the pilot action before
  // auth, data access or a provider call, including on an empty preview.
  if (offer === "individual" && !subscriptionCheckoutReady()) redirect(pricing);
  const user = await getCurrentUser();
  if (!user?.id)
    redirect(
      offer === "individual"
        ? `/login?callbackUrl=${encodeURIComponent(pricing)}`
        : "/login?callbackUrl=/pricing",
    );
  if (!user.email) redirect(failureUrl + "missing-email");
  const parsed = parseCheckoutSelection(formData);
  if (parsed.status === "invalid") redirect(failureUrl + parsed.error);
  const requestHeaders = await headers();
  let result: Awaited<ReturnType<typeof createMembershipCheckout>>;
  try {
    result = await createMembershipCheckout({
      ...parsed.selection,
      offer,
      quotedCents: formData.get("quotedCents"),
      user: { id: user.id, email: user.email },
      requestOrigin: requestHeaders.get("origin"),
      country:
        requestHeaders.get("x-vercel-ip-country") ?? requestHeaders.get("cf-ipcountry") ?? "US",
    });
  } catch (error) {
    if (error instanceof ErasureSentinelRefusal) redirect("/checkout/support");
    // Log what failed without customer data, then send the buyer back to pricing.
    console.error("Subscription checkout could not start", safeErrorSummary(error));
    redirect(failureUrl + "checkout");
  }
  if (result.status === "refused") {
    if (result.reason === "contact-support") redirect("/checkout/support");
    if (result.reason === "already-covered") redirect("/courses");
    if (result.reason === "existing") redirect("/thanks/subscription?existing=true");
    redirect(failureUrl + result.reason);
  }
  redirect(result.url);
}
