import { expect, it } from "vitest";
import { isPriceAvailable } from "@coursebuilder/commerce/select-product-price";
import { priceSchema } from "@coursebuilder/core/schemas/price-schema";
import { proOffer, proSeatCents, PRO_PRODUCT } from "../../src/subscriptions/public-offer";
import { verifyProPrice } from "../../src/subscriptions/volume-price";

const offers = [
  ["annual", "year", 1, [150, 142, 135, 127, 112, 97, 82]],
  ["quarterly", "month", 3, [70, 66, 63, 59, 52, 45, 38]],
  ["monthly", "month", 1, [25, 23, 22, 21, 18, 16, 13]],
] as const;

function fixture([cadence, interval, count, dollars]: (typeof offers)[number]) {
  const price = priceSchema.parse({
    id: `egghead-pro-${cadence}`,
    productId: PRO_PRODUCT,
    status: 1,
    createdAt: null,
    unitAmount: dollars[0],
    fields: {
      stripe: {
        active: true,
        identifier: "price_test",
        productIdentifier: "prod_test",
        livemode: true,
        currency: "usd",
        type: "recurring",
        unitAmountMinor: null,
        supported: false,
        lookupKey: null,
        recurring: { interval, intervalCount: count },
      },
      offer: { offered: true, position: 0 },
    },
  });
  const raw = {
    active: true,
    id: "price_test",
    product: "prod_test",
    livemode: true,
    currency: "usd",
    type: "recurring",
    unit_amount: null,
    transform_quantity: null,
    billing_scheme: "tiered",
    tiers_mode: "volume",
    recurring: { interval, interval_count: count, usage_type: "licensed", trial_period_days: null },
    tiers: [4, 9, 29, 49, 79, 99, null].map((up_to, index) => ({
      up_to,
      unit_amount: Number(dollars[index]) * 100,
      flat_amount: null,
      unit_amount_decimal: String(Number(dollars[index]) * 100),
    })),
  };
  return { price, raw };
}

for (const offer of offers) {
  it(`matches the public ${offer[0]} total for every team size, with no generic fallback`, () => {
    const { price, raw } = fixture(offer);
    const { cadence } = verifyProPrice(raw, price, "prod_test", true);
    expect(cadence).toBe(offer[0]);
    expect(isPriceAvailable(price)).toBe(false);
    for (let seats = 1; seats <= 100; seats++) {
      const band = [5, 10, 30, 50, 80, 100].filter((threshold) => seats >= threshold).length;
      expect(proSeatCents(cadence, seats) * seats).toBe(Number(offer[3][band]) * 100 * seats);
    }
    for (const tier of raw.tiers) {
      const tiers = raw.tiers.map((row) =>
        row === tier ? { ...row, unit_amount: row.unit_amount + 1 } : row,
      );
      expect(() => verifyProPrice({ ...raw, tiers }, price, "prod_test", true)).toThrow(
        "Pro pricing",
      );
    }
  });
}
it.each([0, 1.5, -1, 101, NaN])("rejects invalid quantity %i", (quantity) => {
  expect(() => proSeatCents("annual", quantity)).toThrow();
});
it("refuses a stale, unlisted, mislabeled or generic offer", () => {
  const { price } = fixture(offers[0]);
  for (const changed of [
    { ...price, id: "egghead-pro-monthly" },
    { ...price, productId: "another" },
    { ...price, unitAmount: 149 },
    { ...price, status: 0 },
    { ...price, fields: { ...price.fields, offer: { offered: false, position: 0 } } },
  ])
    expect(proOffer(changed)).toBeNull();
});
it("rejects a foreign account, broken mapping, new interval, extra fee or tier change", () => {
  const { raw, price } = fixture(offers[0]);
  for (const change of [
    { currency: "cad" },
    { type: "one_time" },
    { active: false },
    { product: "other" },
    { id: "other" },
    { livemode: false },
    { billing_scheme: "per_unit" },
    { tiers_mode: "graduated" },
    { unit_amount: 15000 },
    { transform_quantity: { divide_by: 3 } },
    { tiers: raw.tiers.slice(0, 5) },
    ...[
      { interval: "month" },
      { interval_count: 2 },
      { trial_period_days: 7 },
      { usage_type: "metered" },
    ].map((patch) => ({
      recurring: { ...raw.recurring, ...patch },
    })),
    ...[
      { flat_amount: 1 },
      { up_to: 6 },
      { flat_amount_decimal: "0.01" },
      { unit_amount_decimal: "15000.1" },
    ].map((patch) => ({
      tiers: raw.tiers.map((row, index) => (index === 0 ? { ...row, ...patch } : row)),
    })),
  ])
    expect(() => verifyProPrice({ ...raw, ...change }, price, "prod_test", true)).toThrow(
      "Pro pricing",
    );
});
