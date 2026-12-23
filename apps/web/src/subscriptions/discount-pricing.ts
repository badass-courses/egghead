import { discountKey, resolveDiscount, type DiscountTerms } from "@egghead/discounts/catalog";
import { isLocalMembershipEnabled } from "../local-membership/catalog";
import { isReadOnlyBeta } from "../runtime";
import type { ProInterval } from "./public-offer";

export type DisplayDiscount = {
  selection: string;
  key: string;
  total: number;
  duration: DiscountTerms["duration"];
};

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
