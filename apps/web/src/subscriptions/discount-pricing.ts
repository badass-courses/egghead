import {
  discountKey,
  discountSelection,
  resolveDiscount,
  type DiscountTerms,
} from "@egghead/discounts/catalog";
import { isLocalMembershipEnabled } from "../local-membership/catalog";
import { isReadOnlyBeta } from "../runtime";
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
  catalog: unknown,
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
    const terms = resolveDiscount(selection, interval, country, catalog);
    if (!terms) return null;
    return { selection, key: discountKey(terms), total: terms.total, duration: terms.duration };
  } catch {
    return "unavailable";
  }
}

/** The coupon or regional price an address asks for, to keep in the next one. Only while
 * it holds for this plan: pricing has no button for one that doesn't, so there the buyer
 * gets the usual price. A sale is never kept, because pricing finds it by itself.
 *
 * Without a catalog (`null`: the read failed) nobody knows, so the choice stays. Pricing
 * checks it again and sells nothing until it can.
 */
export function keptDiscount(
  query: Record<string, string | string[] | undefined>,
  plan: ProInterval | null,
  country: string,
  catalog: unknown,
) {
  const { coupon, ppp } = query;
  if (plan && catalog === null) {
    if (coupon === undefined) return ppp === "1" ? "ppp" : undefined;
    const code = discountSelection.safeParse(`coupon:${String(coupon)}`);
    return code.success && typeof coupon === "string" && ppp === undefined ? code.data : undefined;
  }
  const discount = plan ? displayDiscount(query, plan, country, catalog) : null;
  if (!discount || discount === "unavailable" || discount.selection === "sale") return undefined;
  return discount.selection;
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
  catalog: unknown,
): { discount: DisplayDiscount | null | "unavailable"; regional: RegionalPrice | null } {
  const asked = displayDiscount(query, interval, country, catalog);
  if (query["coupon"] !== undefined) return { discount: asked, regional: null };
  const shown = displayDiscount({}, interval, country, catalog);
  const regional = shown === "unavailable" ? null : regionalPrice(interval, country, catalog);
  const lasting =
    shown && shown !== "unavailable" && shown.duration.kind === "forever" ? shown : null;
  if (!regional || shown === "unavailable" || (lasting && lasting.total <= regional.total)) {
    const usual =
      query["ppp"] === "1" &&
      (asked === "unavailable"
        ? INTERVALS.some((plan) => regionalPrice(plan, country, catalog))
        : asked && lasting && lasting.total < asked.total);
    return { discount: usual ? shown : asked, regional: null };
  }
  return { discount: shown, regional };
}

function regionalPrice(
  interval: ProInterval,
  country: string,
  catalog: unknown,
): RegionalPrice | null {
  try {
    const terms = resolveDiscount("ppp", interval, country, catalog);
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
