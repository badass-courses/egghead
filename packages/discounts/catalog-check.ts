import { getPPPDiscountPercent } from "@coursebuilder/commerce/parity-coupon";
import { z } from "zod";
import { discountCatalog, resolveDiscount, type DiscountTerms } from "./src/catalog";
import { verifyStripeCoupon } from "./src/stripe";

const input = z.strictObject({
  product: z.string().regex(/^[A-Za-z0-9_-]+$/),
  discounts: discountCatalog.min(1),
  // Active coupons the loader had to leave out. Buyers don't get them.
  ignored: z.int().nonnegative().default(0),
  coupons: z.array(z.looseObject({ id: z.string().min(1) })).optional(),
});

// Find a qualifying country for each configured band using today's parity data.
function parityCountries() {
  const countries = new Map<number, string>();
  for (let i = 0; i < 26 * 26; i++) {
    const code = String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26));
    const percent = Math.round(getPPPDiscountPercent(code) * 100);
    if (percent > 0) countries.set(percent, code);
  }
  return countries;
}

const periodMonths = { monthly: 1, quarterly: 3, annual: 12 };
export function expectedRenewalCents(terms: DiscountTerms) {
  const { duration } = terms;
  return duration.kind === "forever" ||
    (duration.kind === "repeating" && duration.months > periodMonths[terms.interval])
    ? terms.total
    : terms.subtotal;
}

/** Check every offer against its Stripe coupon. Only return row numbers and prices. Provider errors can contain private references. */
export async function checkCatalog(
  raw: unknown,
  retrieve?: (coupon: string) => Promise<unknown>,
  now = Date.now(),
) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid-input" } as const;
  const { product, discounts, ignored, coupons } = parsed.data;
  // Active database rows can outlive their expiry. Offline fixtures remain strict.
  const offers = discounts
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !retrieve || row.expiresAt === null || row.expiresAt * 1000 > now);
  if (!offers.length) return { ok: false, reason: "invalid-input" } as const;
  const fixtures = new Map(coupons?.map((c) => [c.id, c]));
  if (retrieve ? coupons !== undefined : !coupons || fixtures.size !== coupons.length)
    return { ok: false, reason: "invalid-source" } as const;

  const countries = parityCountries();
  const env = { EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1" };
  const reads = new Map<string, Promise<unknown>>();
  function lookup(id: string) {
    if (!retrieve) return fixtures.get(id);
    const cached = reads.get(id);
    if (cached) return cached;
    const pending = retrieve(id);
    reads.set(id, pending);
    return pending;
  }
  const results = await Promise.all(
    offers.map(async ({ row, index }) => {
      const interval = row.interval;
      let terms;
      try {
        const country =
          row.selection === "ppp" && "percentOff" in row.amount
            ? countries.get(row.amount.percentOff)
            : "US";
        if (!country) throw new Error();
        terms = resolveDiscount(row.selection, row.interval, country, discounts, env, now);
        if (!terms || terms.coupon !== row.coupon || terms.expiresAt !== row.expiresAt)
          throw new Error();
      } catch {
        return { row: index + 1, interval, ok: false, reason: "unavailable-offer" };
      }
      try {
        const coupon = await lookup(row.coupon);
        verifyStripeCoupon(coupon, terms, false, product, now);
        return {
          row: index + 1,
          interval,
          ok: true,
          firstCents: terms.total,
          renewalCents: expectedRenewalCents(terms),
        };
      } catch {
        return { row: index + 1, interval, ok: false, reason: "unavailable-coupon" };
      }
    }),
  );
  return {
    ok: ignored === 0 && results.every((result) => result.ok),
    ...(ignored ? { ignored } : {}),
    results,
  };
}

export function testCouponReader(key: string | undefined, request: typeof fetch) {
  if (!key || !/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)) throw new Error();
  return async (coupon: string): Promise<unknown> => {
    const response = await request(
      "https://api.stripe.com/v1/coupons/" +
        encodeURIComponent(coupon) +
        "?expand%5B%5D=applies_to",
      {
        method: "GET",
        headers: { Authorization: "Bearer " + key, "Stripe-Version": "2024-06-20" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw new Error();
    return response.json();
  };
}
