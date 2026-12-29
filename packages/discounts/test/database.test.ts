import { afterEach, expect, it, vi } from "vitest";
import { decodeCoupons, type CouponRecord } from "../src/database";

const record: CouponRecord = {
  id: "row",
  code: "SAVE",
  default: false,
  expires: null,
  maxUses: -1,
  fields: {},
  type: "special",
  stripeCoupon: "synthetic",
  percentageDiscount: "0.29",
  amountDiscount: null,
};
afterEach(() => vi.restoreAllMocks());

it("offers a plain coupon once on every plan", () => {
  const row = {
    selection: "coupon:SAVE",
    coupon: "synthetic",
    amount: { percentOff: 29 },
    duration: { kind: "once" },
    expiresAt: null,
  };
  const expected = ["monthly", "quarterly", "annual"].map((interval) =>
    Object.assign({ interval }, row),
  );
  expect(decodeCoupons([record])).toEqual(expected);
  expect(decodeCoupons([{ ...record, fields: null }])).toEqual(expected);
});

it("reads plans, duration, cents and expiry", () => {
  const duration = { kind: "repeating", months: 4 };
  const [row, ...rest] = decodeCoupons([
    {
      ...record,
      percentageDiscount: "0.00",
      amountDiscount: 999,
      expires: new Date(2_000_999),
      fields: { plans: ["annual"], duration, stackable: false },
    },
  ]);
  expect(rest).toEqual([]);
  expect(row).toMatchObject({
    interval: "annual",
    amount: { amountOffCents: 999 },
    duration,
    expiresAt: 2000,
  });
});

it("maps the default coupon to the sale and the ppp type to regional pricing", () => {
  const selections = (patch: Partial<CouponRecord>) => [
    ...new Set(decodeCoupons([{ ...record, ...patch }]).map((row) => row.selection)),
  ];
  expect(selections({ default: true })).toEqual(["sale"]);
  expect(
    selections({ type: "ppp", code: null, fields: { duration: { kind: "forever" } } }),
  ).toEqual(["ppp"]);
});

it.each<Partial<CouponRecord>>([
  { fields: { eligibilityCondition: { type: "hasValidProductPurchase", productId: "other" } } },
  { type: "ppp" },
  { type: "ppp", fields: { duration: { kind: "repeating", months: 2 } } },
  { maxUses: 10 },
  { code: null },
  { stripeCoupon: null },
  { percentageDiscount: "1.00" },
  { percentageDiscount: "0.00" },
  { percentageDiscount: null },
  { amountDiscount: -1 },
  { fields: { plans: [] } },
  { fields: { plans: ["weekly"] } },
  { fields: { duration: { kind: "repeating" } } },
])("ignores a coupon it can't honour and keeps the rest %j", (patch) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const rows = decodeCoupons([
    { ...record, ...patch },
    { ...record, code: "GOOD" },
  ]);
  expect(new Set(rows.map((row) => row.selection))).toEqual(new Set(["coupon:GOOD"]));
  expect(warn).toHaveBeenCalledOnce();
});

it("tells a caller that asks which coupon it left out", () => {
  const warn = vi.spyOn(console, "warn");
  const ignored = vi.fn();
  const limited = { ...record, id: "limited", maxUses: 10 };
  decodeCoupons([limited, record], ignored);
  expect(ignored.mock.calls).toEqual([[limited]]);
  expect(warn).not.toHaveBeenCalled();
});
