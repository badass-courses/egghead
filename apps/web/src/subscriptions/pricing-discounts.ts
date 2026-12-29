import { contentReturnPath } from "@egghead/core/content-return";
import { discountQuery } from "@egghead/core/membership-offer";
import { loadDiscounts } from "./discount-catalog";
import { keptDiscount } from "./discount-pricing";
import { individualPlan, individualPricing } from "./individual-pricing";
import type { ProInterval } from "./public-offer";

export async function loadPricingDiscounts() {
  try {
    return await loadDiscounts();
  } catch {
    console.error("Pricing could not read the Pro coupon catalog");
    return null;
  }
}

/** `keptDiscount` against the coupon tables. They are read only for an address that asks
 * for a discount. If the read fails the choice is dropped, so the page still opens. */
export async function currentKeptDiscount(
  query: Record<string, string | string[] | undefined>,
  plan: ProInterval | null,
  country: string,
) {
  if (!plan || (query["coupon"] ?? query["ppp"]) === undefined) return undefined;
  return keptDiscount(query, plan, country, await loadPricingDiscounts());
}

/** The same for the one a submitted form names. */
export async function postedDiscount(
  form: Pick<FormData, "getAll">,
  field: string,
  plan: ProInterval | null,
  country: string,
) {
  const [selection, ...more] = form.getAll(field);
  if (typeof selection !== "string" || more.length > 0) return undefined;
  const query = new URLSearchParams(discountQuery(selection));
  return currentKeptDiscount(Object.fromEntries(query), plan, country);
}

/** The plans, for someone on the sign-in page who has no account yet. They came from a
 * lesson, or from pricing with one to go back to: keep it either way, and their discount. */
export async function plansFromSignIn(callback: string, country: string) {
  const query = new URLSearchParams(callback.split("?")[1]);
  const returnTo = contentReturnPath(callback) ?? contentReturnPath(query.get("returnTo"));
  const plan = callback.startsWith("/pricing?") ? individualPlan(query.get("plan")) : null;
  const discount = await currentKeptDiscount(Object.fromEntries(query), plan, country);
  if (discount) return individualPricing(plan, "start", returnTo) + discountQuery(discount);
  return returnTo ? individualPricing(null, "start", returnTo) : "/pricing";
}
