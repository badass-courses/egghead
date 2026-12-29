import { discountKey, resolveDiscount, type DiscountTerms } from "@egghead/discounts/catalog";
import { isLocalMembershipEnabled } from "../local-membership/catalog";
import { isReadOnlyBeta } from "../runtime";
import { contentReturnPath } from "@egghead/core/content-return";
import { discountQuery } from "@egghead/core/membership-offer";
import { individualPlan, individualPricing } from "./individual-pricing";
import type { ProInterval } from "./public-offer";

export type DisplayDiscount = {
  selection: string;
  key: string;
  total: number;
  duration: DiscountTerms["duration"];
};

export type RegionalPrice = DisplayDiscount & { country: string; percentOff: number };

const INTERVALS = ["monthly", "quarterly", "annual"] as const satisfies ProInterval[];

/** Only Vercel's own geolocation may qualify a buyer for regional pricing.
 * Vercel is absent in a local rehearsal, which can name a country instead.
 */
export function discountCountry(headers: Pick<Headers, "get">) {
  const rehearsal = process.env["EGGHEAD_LOCAL_COUNTRY"];
  if (rehearsal && isLocalMembershipEnabled() && !isReadOnlyBeta()) return rehearsal;
  return headers.get("x-vercel-ip-country") ?? "US";
}

export function displayDiscount(
  query: Record<string, string | string[] | undefined>,
  interval: ProInterval,
  country: string,
): DisplayDiscount | null | "unavailable" {
  const coupon = query["coupon"];
  const ppp = query["ppp"];
  if (
    (coupon !== undefined && (typeof coupon !== "string" || ppp !== undefined)) ||
    (ppp !== undefined && ppp !== "1")
  )
    return "unavailable";
  const selection = coupon !== undefined ? "coupon:" + coupon : ppp ? "ppp" : "sale";
  try {
    const terms = resolveDiscount(selection, interval, country);
    if (!terms) return null;
    return { selection, key: discountKey(terms), total: terms.total, duration: terms.duration };
  } catch {
    return "unavailable";
  }
}

/** The coupon or regional price an address asks for, to keep in the next one. Only while
 * it holds for this plan: pricing has no button for one that doesn't, so there the buyer
 * gets the usual price. A sale is never kept, because pricing finds it by itself.
 */
export function keptDiscount(
  query: Record<string, string | string[] | undefined>,
  plan: ProInterval | null,
  country: string,
) {
  const discount = plan ? displayDiscount(query, plan, country) : null;
  if (!discount || discount === "unavailable" || discount.selection === "sale") return undefined;
  return discount.selection;
}

/** The same for the one a submitted form names. */
export function postedDiscount(
  form: Pick<FormData, "getAll">,
  field: string,
  plan: ProInterval | null,
  country: string,
) {
  const [selection, ...more] = form.getAll(field);
  if (typeof selection !== "string" || more.length > 0) return undefined;
  const query = new URLSearchParams(discountQuery(selection));
  return keptDiscount(Object.fromEntries(query), plan, country);
}

/** The plans, for someone on the sign-in page who has no account yet. They came from a
 * lesson, or from pricing with one to go back to: keep it either way, and their discount. */
export function plansFromSignIn(callback: string, country: string) {
  const query = new URLSearchParams(callback.split("?")[1]);
  const returnTo = contentReturnPath(callback) ?? contentReturnPath(query.get("returnTo"));
  const plan = callback.startsWith("/pricing?") ? individualPlan(query.get("plan")) : null;
  const discount = keptDiscount(Object.fromEntries(query), plan, country);
  if (discount) return individualPricing(plan, "start", returnTo) + discountQuery(discount);
  return returnTo ? individualPricing(null, "start", returnTo) : "/pricing";
}

/** One plan's price without and with the buyer's regional discount. The regional one
 * is never offered beside a coupon, because the two don't add up, nor when a sale
 * that also lasts forever costs the same or less. A sale for the first payments
 * renews at the regular price, so then the buyer sees both and chooses.
 *
 * Someone who picked it for one plan (`ppp=1`) can still look at the others: a plan
 * without one has its usual price, as long as some plan has one in this country. So
 * does a plan with a lasting sale that costs less.
 */
export function pricesFor(
  query: Record<string, string | string[] | undefined>,
  interval: ProInterval,
  country: string,
): { discount: DisplayDiscount | null | "unavailable"; regional: RegionalPrice | null } {
  const asked = displayDiscount(query, interval, country);
  if (query["coupon"] !== undefined) return { discount: asked, regional: null };
  const shown = displayDiscount({}, interval, country);
  const regional = shown === "unavailable" ? null : regionalPrice(interval, country);
  const lasting =
    shown && shown !== "unavailable" && shown.duration.kind === "forever" ? shown : null;
  if (!regional || shown === "unavailable" || (lasting && lasting.total <= regional.total)) {
    const usual =
      query["ppp"] === "1" &&
      (asked === "unavailable"
        ? INTERVALS.some((plan) => regionalPrice(plan, country))
        : asked && lasting && lasting.total < asked.total);
    return { discount: usual ? shown : asked, regional: null };
  }
  return { discount: shown, regional };
}

function regionalPrice(interval: ProInterval, country: string): RegionalPrice | null {
  try {
    const terms = resolveDiscount("ppp", interval, country);
    const name = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }).of(country);
    if (!terms || !name || !("percentOff" in terms.amount)) return null;
    return {
      selection: "ppp",
      key: discountKey(terms),
      total: terms.total,
      duration: terms.duration,
      country: name,
      percentOff: terms.amount.percentOff,
    };
  } catch {
    // No regional price for this country.
    return null;
  }
}
