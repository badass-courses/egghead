import { discountKey, resolveDiscount, type DiscountTerms } from "@egghead/discounts/catalog";
import type { ProInterval } from "./public-offer";

export type DisplayDiscount = {
  selection: string;
  key: string;
  total: number;
  duration: DiscountTerms["duration"];
};

export type RegionalPrice = DisplayDiscount & { country: string; percentOff: number };

const INTERVALS = ["monthly", "quarterly", "annual"] as const satisfies ProInterval[];

/** Only Vercel's own geolocation may qualify a buyer for regional pricing. */
export function discountCountry(headers: Pick<Headers, "get">) {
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

/** One plan's price without and with the buyer's regional discount. The regional one
 * is offered only when it costs less than the price already shown, and never beside
 * a coupon, because the two don't add up.
 *
 * Someone who picked it for one plan (`ppp=1`) can still look at the others: a plan
 * without one has its usual price, as long as some plan has one in this country. So
 * does a plan with a sale that costs less.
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
  if (!regional || shown === "unavailable" || (shown && shown.total <= regional.total)) {
    const usual =
      query["ppp"] === "1" &&
      (asked === "unavailable"
        ? INTERVALS.some((plan) => regionalPrice(plan, country))
        : asked && shown && shown !== "unavailable" && shown.total < asked.total);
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
