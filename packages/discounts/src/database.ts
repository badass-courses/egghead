import { z } from "zod";
import { discountCatalog, durationSchema, proIntervals, type DiscountRow } from "./catalog";

/** An active egghead_Coupon restricted to Pro, joined to its active
 * egghead_MerchantCoupon. Each app runs that query with its own driver. */
export type CouponRecord = {
  id: string;
  code: string | null;
  default: boolean;
  expires: Date | null;
  maxUses: number;
  fields: unknown;
  type: string | null;
  stripeCoupon: string | null;
  percentageDiscount: string | null;
  amountDiscount: number | null;
};

const couponFields = z.looseObject({
  // Pro checkout can't check who qualifies, so a restricted coupon isn't public.
  eligibilityCondition: z.undefined().optional(),
  plans: z
    .array(z.enum(proIntervals))
    .min(1)
    .default([...proIntervals]),
  duration: durationSchema.default({ kind: "once" }),
});

function selection({ type, default: sale, code }: CouponRecord) {
  if (type === "ppp") return "ppp";
  return sale ? "sale" : `coupon:${code ?? ""}`;
}

function decode(record: CouponRecord) {
  const fields = couponFields.safeParse(record.fields ?? {});
  // Nothing here counts redemptions. Set a limit on the Stripe coupon instead.
  if (!fields.success || record.maxUses !== -1) return null;
  const { plans, duration } = fields.data;
  if (record.type === "ppp" && duration.kind !== "forever") return null;
  const rows = discountCatalog.safeParse(
    [...new Set(plans)].map((interval) => ({
      selection: selection(record),
      interval,
      coupon: record.stripeCoupon,
      expiresAt: record.expires && Math.floor(record.expires.getTime() / 1000),
      duration,
      amount: record.amountDiscount
        ? { amountOffCents: record.amountDiscount }
        : { percentOff: Math.round(Number(record.percentageDiscount) * 100) },
    })),
  );
  return rows.success ? rows.data : null;
}

/** One unusable coupon must not take the other offers down with it. */
export function decodeCoupons(
  records: readonly CouponRecord[],
  ignored = ({ id }: CouponRecord) =>
    console.warn("Pro coupon ignored: unsupported settings", { couponId: id }),
): DiscountRow[] {
  return records.flatMap((record) => {
    const rows = decode(record);
    if (!rows) ignored(record);
    return rows ?? [];
  });
}
