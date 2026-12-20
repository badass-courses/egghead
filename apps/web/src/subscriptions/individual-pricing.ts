import { contentReturnPath, returnQuery } from "@egghead/core/content-return";
import type { ProInterval } from "./public-offer";

// The handoff carries only a display preference. The live catalogue and
// submitted quote still determine the product, seat count and amount.
export function individualPlan(value: unknown): ProInterval | null {
  return value === "monthly" || value === "quarterly" || value === "annual" ? value : null;
}

export function individualPricing(
  plan?: ProInterval | null,
  intent: "start" | "resume" = "start",
  returnTo?: string | null,
) {
  return (
    "/pricing?checkout=individual" +
    (plan ? `&plan=${plan}` : "") +
    (intent === "resume" ? "&resume=1" : "") +
    returnQuery(returnTo)
  );
}

export function classicPricing(plan?: ProInterval | null) {
  return "https://egghead.io/pricing?checkout=classic" + (plan ? `&plan=${plan}` : "");
}

export function individualSignIn(
  plan?: ProInterval | null,
  intent: "start" | "resume" = "start",
  returnTo?: string | null,
) {
  return `/login?callbackUrl=${encodeURIComponent(individualPricing(plan, intent, returnTo))}`;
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
  if (!callback.startsWith("/pricing?checkout=individual")) return null;
  const returnTo = contentReturnPath(new URLSearchParams(callback.split("?")[1]).get("returnTo"));
  for (const plan of [null, "monthly", "quarterly", "annual"] as const) {
    if (callback === individualPricing(plan, "start", returnTo))
      return { signup: classicPricing(plan) };
    if (callback === individualPricing(plan, "resume", returnTo)) return { signup: null };
  }
  return null;
}
