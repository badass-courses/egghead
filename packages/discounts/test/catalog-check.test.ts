import { expect, it, vi } from "vitest";
import { checkCatalog, testCouponReader } from "../catalog-check";

const fixed = {
  selection: "coupon:SAVE",
  interval: "quarterly",
  coupon: "fixture-fixed",
  expiresAt: null,
  duration: { kind: "repeating", months: 3 },
  amount: { amountOffCents: 999 },
};
const parity = {
  selection: "ppp",
  interval: "monthly",
  coupon: "fixture-regional",
  expiresAt: null,
  duration: { kind: "forever" },
  amount: { percentOff: 45 },
};
const coupon = {
  id: fixed.coupon,
  valid: true,
  livemode: false,
  amount_off: 999,
  currency: "usd",
  percent_off: null,
  duration: "repeating",
  duration_in_months: 3,
  redeem_by: null,
  applies_to: { products: ["pro"] },
};
const regional = {
  ...coupon,
  id: parity.coupon,
  duration: "forever",
  duration_in_months: null,
  amount_off: null,
  percent_off: 45,
  currency: null,
};
const web = { product: "pro", discounts: [fixed, parity] };
const fixture = {
  web,
  builder: { ...web, discounts: [parity, fixed] },
  coupons: [coupon, regional],
};

it("compares complete catalogs independent of order and prices the next billing date", async () => {
  expect(await checkCatalog(fixture)).toEqual({
    ok: true,
    results: [
      { ok: true, row: 1, interval: "quarterly", firstCents: 6001, renewalCents: 7000 },
      { ok: true, row: 2, interval: "monthly", firstCents: 1375, renewalCents: 1375 },
    ],
  });
});
it.each([
  { valid: false },
  { livemode: true },
  { currency: "eur" },
  { amount_off: 998 },
  { percent_off: 1 },
  { duration: "once" },
  { duration_in_months: 2 },
  { redeem_by: 1 },
  { applies_to: { products: ["other"] } },
])("rejects a bad fixed coupon %j without printing its reference", async (patch) => {
  const report = await checkCatalog({ ...fixture, coupons: [{ ...coupon, ...patch }, regional] });
  expect(report).toMatchObject({
    ok: false,
    results: [
      { ok: false, row: 1 },
      { ok: true, row: 2 },
    ],
  });
  expect(JSON.stringify(report)).not.toContain(fixed.coupon);
});
it.each([
  { coupons: [coupon] },
  { coupons: [coupon, regional, regional] },
  { coupons: [coupon, { ...regional, percent_off: 40 }] },
  { coupons: [coupon, { ...regional, currency: "eur" }] },
])("rejects missing, ambiguous or incorrect coupons ($#)", async ({ coupons }) => {
  expect((await checkCatalog({ ...fixture, coupons })).ok).toBe(false);
});
it.each([
  { discounts: [] },
  { discounts: [fixed, fixed] },
  { discounts: [{ ...parity, duration: { kind: "once" } }] },
  { discounts: [{ ...fixed, expiresAt: 1 }] },
])("rejects empty, ambiguous or unavailable mappings ($#)", async ({ discounts }) => {
  const deployment = { ...web, discounts };
  expect((await checkCatalog({ ...fixture, web: deployment, builder: deployment })).ok).toBe(false);
});
it("refuses drift or mixed sources before reading Stripe and redacts provider failures", async () => {
  const read = vi.fn(async () => {
    throw new Error("private-reference");
  });
  await Promise.all(
    [
      { ...web, product: "other" },
      { ...web, discounts: [fixed] },
      { ...web, discounts: [parity, { ...fixed, coupon: "other" }] },
    ].map(async (builder) => {
      expect(await checkCatalog({ web, builder }, read)).toEqual({
        ok: false,
        reason: "catalog-mismatch",
      });
    }),
  );
  expect((await checkCatalog(fixture, read)).ok).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const failed = await checkCatalog({ web, builder: web }, read);
  expect(failed.ok).toBe(false);
  expect(JSON.stringify(failed)).not.toContain("private-reference");
  expect(
    (
      await checkCatalog({ web, builder: web }, async (id) =>
        fixture.coupons.find((c) => c.id === id),
      )
    ).ok,
  ).toBe(true);
});

it("only reads expanded coupons with an explicit test key and never follows redirects", async () => {
  const request = vi.fn(async () => Response.json(coupon));
  for (const key of [undefined, "", "sk_live_fixture", "rk_live_fixture", "not-a-key"])
    expect(() => testCouponReader(key, request)).toThrow();
  expect(request).not.toHaveBeenCalled();
  const deployment = { product: "pro", discounts: [fixed, { ...fixed, interval: "monthly" }] };
  const result = await checkCatalog(
    { web: deployment, builder: deployment },
    testCouponReader("rk_test_synthetic", request),
  );
  expect(result.ok).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(
    "https://api.stripe.com/v1/coupons/fixture-fixed?expand%5B%5D=applies_to",
    expect.objectContaining({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({ Authorization: "Bearer rk_test_synthetic" }),
    }),
  );
});
