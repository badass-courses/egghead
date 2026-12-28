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

/** The lesson or course a submitted form came from, if it names exactly one. */
export function postedReturn(form: Pick<FormData, "getAll">) {
  const paths = form.getAll("returnTo");
  return paths.length === 1 ? contentReturnPath(paths[0]) : null;
}

/** The plans, for someone on the sign-in page who has no account yet. They came from a
 * lesson, or from pricing with one to go back to: keep it either way. */
export function plansFromSignIn(callback: string) {
  const returnTo =
    contentReturnPath(callback) ??
    contentReturnPath(new URLSearchParams(callback.split("?")[1]).get("returnTo"));
  return returnTo ? individualPricing(null, "start", returnTo) : "/pricing";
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
  returnTo?: string | null,
  selection?: string,
) {
  return `/login?callbackUrl=${encodeURIComponent(individualPricing(plan, intent, returnTo) + discountQuery(selection))}`;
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
    const start = individualPricing(plan, "start", returnTo);
    if (callback === start) return { signup: classicPricing(plan) };
    if (
      plan &&
      callback.startsWith(start) &&
      /^&(ppp=1|coupon=[A-Za-z0-9_-]{1,64})$/.test(callback.slice(start.length))
    )
      return { signup: null };
    if (callback === individualPricing(plan, "resume", returnTo)) return { signup: null };
  }
  return null;
}
