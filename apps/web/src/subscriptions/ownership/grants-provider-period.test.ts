import { describe, expect, it } from "vitest";
import {
  getStripeSubscriptionCurrentPeriodEnd,
  getStripeSubscriptionCurrentPeriodStart,
  getStripeSubscriptionQuantity,
} from "../stripe";

describe("provider periods independent of seat count", () => {
  it("reads root billing periods and quantity zero without stripping price or plan", () => {
    const raw = {
      current_period_start: 100,
      current_period_end: 200,
      items: { data: [{ quantity: 0, price: { id: "price_synthetic" } }] },
    };
    expect(getStripeSubscriptionCurrentPeriodEnd(raw)).toBe(200);
    expect(getStripeSubscriptionCurrentPeriodStart(raw)).toBe(100);
    expect(getStripeSubscriptionQuantity(raw)).toBe(0);
  });
  it("supports item-level period shape and refuses ambiguous starts", () => {
    expect(
      getStripeSubscriptionCurrentPeriodStart({
        current_period_start: null,
        items: { data: [{ quantity: 0, current_period_start: 100, current_period_end: 200 }] },
      }),
    ).toBe(100);
    expect(
      getStripeSubscriptionCurrentPeriodEnd({
        items: { data: [{ quantity: 0, current_period_end: 200 }] },
      }),
    ).toBe(200);
    expect(
      getStripeSubscriptionCurrentPeriodStart({
        items: { data: [{ current_period_start: 100 }, { current_period_start: 101 }] },
      }),
    ).toBeNull();
  });
});
