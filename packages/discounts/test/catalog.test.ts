import { expect, it } from "vitest";
import { discountKey, resolveDiscount, verifyDiscount, readDiscount } from "../src/catalog";
import { matchesDiscountPayment, verifyStripeCoupon } from "../src/stripe";

const base = { coupon: "synthetic", expiresAt: null, duration: { kind: "once" } };
const catalog = (rows: unknown[]) => ({
  EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
  EGGHEAD_PRO_DISCOUNTS: JSON.stringify(rows),
});
const examples = [
  { selection: "coupon:SAVE", amount: { amountOffCents: 999 }, duration: { kind: "once" } },
  {
    selection: "coupon:PRO",
    amount: { percentOff: 17 },
    duration: { kind: "repeating", months: 4 },
  },
  { selection: "ppp", amount: { percentOff: 45 }, duration: { kind: "forever" } },
  { selection: "sale", amount: { percentOff: 20 }, duration: { kind: "once" } },
] as const;

for (const [interval, subtotal] of [
  ["monthly", 2500],
  ["quarterly", 7000],
  ["annual", 15000],
] as const) {
  const env = catalog(examples.map((entry) => ({ ...base, interval, ...entry })));
  for (const { selection, amount, duration } of examples) {
    it(`checks ${selection} for ${interval} from quote through the original paid invoice`, () => {
      const terms = resolveDiscount(selection, interval, "SK", env);
      if (!terms) throw new Error("Missing offer");
      const percent = "percentOff" in amount ? amount.percentOff : null;
      const off = percent ? (subtotal * percent) / 100 : 999;
      const total = subtotal - off;
      expect(terms).toMatchObject({ total, subtotal, duration });
      const request = { selection, key: discountKey(terms) };
      expect(verifyDiscount(request, interval, "SK", env)).toEqual(terms);
      expect(() => verifyDiscount({ ...request, total: 1 }, interval, "SK", env)).toThrow();
      expect(() => verifyDiscount(request, interval, "US", env)).toThrow();
      const coupon = {
        id: base.coupon,
        livemode: true,
        valid: true,
        redeem_by: null,
        amount_off: percent ? null : off,
        currency: percent ? null : "usd",
        percent_off: percent,
        duration: duration.kind,
        duration_in_months: duration.kind === "repeating" ? duration.months : null,
      };
      verifyStripeCoupon(coupon, terms, true, "product");
      const metadata = { country: "SK", egghead_discount: JSON.stringify(terms) };
      const discount = {
        id: "discount",
        coupon,
        promotion_code: null,
        subscription: "sub",
        end: duration.kind === "repeating" ? 4102444800 : null,
      };
      const invoice = {
        livemode: true,
        billing_reason: "subscription_create",
        status: "paid",
        currency: "usd",
        customer: "customer",
        subscription: "sub",
        amount_paid: total,
        amount_remaining: 0,
        starting_balance: 0,
        ending_balance: 0,
        subtotal,
        total,
        discounts: [discount],
        total_discount_amounts: [{ discount: "discount", amount: off }],
      };
      const payment = {
        customer: { id: "customer" },
        subscription: {
          id: "sub",
          metadata,
          discounts: duration.kind === "once" ? [] : ["discount"],
        },
        invoice,
        metadata,
        created: 123,
        payment_status: "paid",
        payment_method_types: ["card"],
        currency: "usd",
        amount_subtotal: subtotal,
        amount_total: total,
        total_details: { amount_tax: 0, amount_discount: off },
      };
      expect(matchesDiscountPayment(payment, interval, true)).toBe(true);
      for (const settlement of [
        { amount_paid: total - 100, starting_balance: -100, ending_balance: 0 },
        { amount_paid: 0, starting_balance: -total, ending_balance: 0 },
        { amount_paid: 0, starting_balance: -total - 50, ending_balance: -50 },
      ])
        expect(
          matchesDiscountPayment(
            { ...payment, invoice: { ...invoice, ...settlement } },
            interval,
            true,
          ),
        ).toBe(true);
      for (const patch of [
        { subscription: { ...payment.subscription, discounts: ["another"] } },
        { subscription: { ...payment.subscription, discounts: ["discount", "another"] } },
        { amount_total: 0 },
        { amount_total: total + 1 },
        { amount_subtotal: total },
        { payment_method_types: ["card", "link"] },
        { metadata: { ...metadata, country: "US" } },
        { subscription: { id: "sub", metadata: { ...metadata, egghead_discount: "bad" } } },
        { total_details: { amount_discount: off - 1, amount_tax: 1 } },
      ])
        expect(matchesDiscountPayment({ ...payment, ...patch }, interval, true)).toBe(false);
      for (const patch of [
        { amount_paid: total - 1 },
        { amount_paid: total - 1, starting_balance: 1 },
        { amount_paid: total - 100, starting_balance: -100, ending_balance: -1 },
        { amount_paid: total - 100, starting_balance: -100, ending_balance: null },
        { amount_paid: total - 100, starting_balance: -100, amount_remaining: 1 },
        { amount_paid: total + 1, ending_balance: -1 },
        { amount_paid: 0, starting_balance: -total, total: total + 1 },
        { amount_remaining: undefined },
        { billing_reason: "subscription_cycle" },
        { subscription: "other" },
        { customer: "other" },
        { status: "open" },
        { discounts: [] },
        { discounts: [discount, discount] },
        { discounts: [{ ...discount, promotion_code: "unexpected" }] },
        { total_discount_amounts: [{ discount: "other", amount: off }] },
      ])
        expect(
          matchesDiscountPayment({ ...payment, invoice: { ...invoice, ...patch } }, interval, true),
        ).toBe(false);
      for (const patch of [
        { id: "other" },
        { duration: "bad" },
        { duration_in_months: 13 },
        { percent_off: 33 },
        { livemode: false },
      ]) {
        const changed = { ...coupon, ...patch };
        expect(() => verifyStripeCoupon(changed, terms, true, "product")).toThrow();
        expect(
          matchesDiscountPayment(
            { ...payment, invoice: { ...invoice, discounts: [{ ...discount, coupon: changed }] } },
            interval,
            true,
          ),
        ).toBe(false);
      }
    });
  }
}

it("keeps an accepted regional price when CourseBuilder changes the country rate", () => {
  const env = catalog([{ ...base, ...examples[2], interval: "monthly" }]);
  const terms = resolveDiscount("ppp", "monthly", "SK", env);
  if (!terms) throw new Error("Missing offer");
  // The current SK rate is 45%. A prior session was sold at 40%.
  const prior = { ...terms, amount: { percentOff: 40 }, total: 1500 };
  const saved = JSON.stringify(prior);
  expect(readDiscount(saved, 1000, "checkout")).toBeNull();
  expect(readDiscount(saved, 1000, "fulfillment")).toEqual(prior);
  expect(readDiscount(JSON.stringify({ ...prior, total: 1 }), 1000, "fulfillment")).toBeNull();
});

it("rejects new USD offers below the card minimum", () => {
  const offer = (amount: unknown) =>
    resolveDiscount(
      "sale",
      "monthly",
      "US",
      catalog([{ ...base, selection: "sale", interval: "monthly", amount }]),
    );
  expect(() => offer({ percentOff: 99 })).toThrow();
  expect(() => offer({ amountOffCents: 2451 })).toThrow();
  expect(offer({ amountOffCents: 2450 })?.total).toBe(50);
});

it("checks expiry at creation and accepts delayed deliveries after catalog removal", () => {
  const row = { ...base, ...examples[0], interval: "monthly", expiresAt: 2000 };
  const env = catalog([row]);
  const terms = resolveDiscount(row.selection, "monthly", "US", env, 1999999);
  if (!terms) throw new Error("Missing offer");
  expect(() => resolveDiscount(row.selection, "monthly", "US", env, 2000000)).toThrow();
  expect(readDiscount(JSON.stringify(terms), 1999, "fulfillment")).toEqual(terms);
  expect(readDiscount(JSON.stringify(terms), 2000, "fulfillment")).toBeNull();
  expect(readDiscount(JSON.stringify({ ...terms, total: 1 }), 1999, "fulfillment")).toBeNull();
  const coupon = {
    id: base.coupon,
    livemode: false,
    valid: true,
    redeem_by: null,
    amount_off: 999,
    currency: "usd",
    percent_off: null,
    duration: "once",
    duration_in_months: null,
  };
  for (const patch of [
    { valid: false },
    { redeem_by: 1999 },
    { currency: "eur" },
    { applies_to: { products: ["other"] } },
  ])
    expect(() =>
      verifyStripeCoupon({ ...coupon, ...patch }, terms, false, "product", 1999000),
    ).toThrow();
});

it("refuses invalid or ambiguous mappings and requires the exact enable switch", () => {
  const row = { ...base, ...examples[0], interval: "monthly" };
  for (const rows of [
    [],
    [row, row],
    [{ ...row, interval: "annual" }],
    [{ ...row, amount: { amountOffCents: 0 } }],
    [{ ...row, amount: { percentOff: 20, amountOffCents: 10 } }],
    [{ ...row, amount: { amountOffCents: 2500 } }],
    [{ ...row, duration: { kind: "repeating", months: 0 } }],
  ]) {
    expect(() => resolveDiscount(row.selection, "monthly", "US", catalog(rows))).toThrow();
  }
  for (const flag of [undefined, "true", "0", ""])
    expect(() =>
      resolveDiscount(row.selection, "monthly", "US", {
        ...catalog([row]),
        EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: flag,
      }),
    ).toThrow();
});
