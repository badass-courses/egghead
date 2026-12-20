import type { ProInterval } from "./public-offer";

// The handoff carries only a display preference. The live catalogue and
// submitted quote still determine the product, seat count and amount.
export function individualPlan(value: unknown): ProInterval | null {
  return value === "monthly" || value === "quarterly" || value === "annual" ? value : null;
}

export function individualPricing(plan?: ProInterval | null, intent: "start" | "resume" = "start") {
  return (
    "/pricing?checkout=individual" +
    (plan ? `&plan=${plan}` : "") +
    (intent === "resume" ? "&resume=1" : "")
  );
}

export function classicPricing(plan?: ProInterval | null) {
  return "https://egghead.io/pricing?checkout=classic" + (plan ? `&plan=${plan}` : "");
}

export function discountQuery(selection?: string) {
  if (selection === "ppp") return "&ppp=1";
  if (selection?.startsWith("coupon:")) return "&coupon=" + encodeURIComponent(selection.slice(7));
  return "";
}

export function individualSignIn(
  plan?: ProInterval | null,
  intent: "start" | "resume" = "start",
  selection?: string,
) {
  return `/login?callbackUrl=${encodeURIComponent(individualPricing(plan, intent) + discountQuery(selection))}`;
}

// Only the initial visit may offer signup elsewhere. If a submitted form
// lost its session, return to that plan without offering another payment.
export function membershipLogin(callback: string) {
  if (
    /^\/pricing\?checkout=team&plan=(monthly|quarterly|annual)&quantity=([2-9]|[1-9]\d|100)&resume=1$/.test(
      callback,
    )
  )
    return { signup: null };
  if (
    /^\/pricing\?checkout=individual&plan=(monthly|quarterly|annual)&(ppp=1|coupon=[A-Za-z0-9_-]{1,64})$/.test(
      callback,
    )
  )
    return { signup: null };
  for (const plan of [null, "monthly", "quarterly", "annual"] as const) {
    if (callback === individualPricing(plan)) return { signup: classicPricing(plan) };
    if (callback === individualPricing(plan, "resume")) return { signup: null };
  }
  return null;
}
