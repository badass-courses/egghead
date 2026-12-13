import type { ProInterval } from "./public-offer";

// The handoff carries only a display preference. The live catalogue and
// submitted quote still determine the product, seat count and amount.
export function individualPlan(value: unknown): ProInterval | null {
  return value === "monthly" || value === "quarterly" || value === "annual" ? value : null;
}

export function individualPricing(plan?: ProInterval | null) {
  return "/pricing?checkout=individual" + (plan ? `&plan=${plan}` : "");
}

export function classicPricing(plan?: ProInterval | null) {
  return "https://egghead.io/pricing?checkout=classic" + (plan ? `&plan=${plan}` : "");
}

export function individualSignIn(plan?: ProInterval | null) {
  return `/login?callbackUrl=${encodeURIComponent(individualPricing(plan))}`;
}

/** Only a purchase-page callback gets the alternate signup path. A payment
 * confirmation or a session in progress should never offer another checkout. */
export function signupAlternative(callback: string) {
  if (callback === individualPricing()) return classicPricing();
  for (const plan of ["monthly", "quarterly", "annual"] as const) {
    if (callback === individualPricing(plan)) return classicPricing(plan);
  }
  return null;
}
