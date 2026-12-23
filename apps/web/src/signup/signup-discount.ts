import {
  discountKey,
  discountRequest,
  resolveDiscount,
  verifyDiscount,
  type DiscountTerms,
} from "@egghead/discounts/catalog";
import { z } from "zod";
import { loadDiscounts } from "../subscriptions/discount-catalog";
import { discountCountry } from "../subscriptions/discount-pricing";
import type { ProInterval } from "../subscriptions/public-offer";
import { isNativeSignupEnabled } from "./signup-route";

// The digest binds the coupon, country, expiry, renewal terms and both amounts.
// Keep this small enough to coexist with an earlier attempt in attemptOrder.
export const signupQuote = discountRequest.extend({
  interval: z.enum(["monthly", "quarterly", "annual"]),
  total: z.int().positive(),
});
export type SignupQuote = z.infer<typeof signupQuote>;

export function pinSignupQuote(terms: DiscountTerms): SignupQuote {
  return {
    selection: terms.selection,
    key: discountKey(terms),
    interval: terms.interval,
    total: terms.total,
  };
}

export function signupDiscountEnabled() {
  return (
    isNativeSignupEnabled(process.env) && process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] === "1"
  );
}

export async function startSignupQuote(form: FormData, plan: ProInterval | null, headers: Headers) {
  const fields = ["discountSelection", "discountKey", "quotedCents"];
  const submitted = fields.some((field) => form.has(field));
  if (!signupDiscountEnabled()) return submitted ? "changed" : null;
  if (!plan || form.getAll("plan").length !== 1) return "changed";
  const country = discountCountry(headers);
  try {
    const catalog = await loadDiscounts();
    // An old full-price tab must review a sale that started since rendering.
    if (!submitted) return resolveDiscount("sale", plan, country, catalog) ? "changed" : null;
    if (fields.some((field) => form.getAll(field).length !== 1)) return "changed";
    const terms = verifyDiscount(
      { selection: form.get("discountSelection"), key: form.get("discountKey") },
      plan,
      country,
      catalog,
    );
    return form.get("quotedCents") === String(terms.total) ? pinSignupQuote(terms) : "changed";
  } catch {
    return "changed";
  }
}

export async function currentSignupDiscount(
  quote: SignupQuote,
  plan: ProInterval | null,
  country: string,
) {
  if (!signupDiscountEnabled() || plan !== quote.interval) return null;
  try {
    const terms = verifyDiscount(
      { selection: quote.selection, key: quote.key },
      plan,
      country,
      await loadDiscounts(),
    );
    return terms.total === quote.total ? terms : null;
  } catch {
    return null;
  }
}
