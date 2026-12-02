import { describe, expect, it } from "vitest";
import { getGrantPeriodEnd, getGrantPeriodStart } from "../grants/provider-period";
import { getStripeSubscriptionCurrentPeriodEnd, getStripeSubscriptionQuantity } from "../stripe";

describe("grant-only billing periods independent of seat count", () => {
  it("reads zero-quantity periods without widening shared production readers", () => {
    const raw = {
      current_period_start: 100,
      current_period_end: 200,
      items: { data: [{ quantity: 0, price: { id: "price_synthetic" } }] },
    };
    expect(getGrantPeriodEnd(raw)).toBe(200);
    expect(getGrantPeriodStart(raw)).toBe(100);
    expect(getStripeSubscriptionCurrentPeriodEnd(raw)).toBeNull();
    expect(getStripeSubscriptionQuantity(raw)).toBeNull();
  });
  it("supports item-level periods and refuses ambiguous starts", () => {
    expect(
      getGrantPeriodStart({
        current_period_start: null,
        items: { data: [{ quantity: 0, current_period_start: 100, current_period_end: 200 }] },
      }),
    ).toBe(100);
    expect(getGrantPeriodEnd({ items: { data: [{ quantity: 0, current_period_end: 200 }] } })).toBe(
      200,
    );
    expect(
      getGrantPeriodStart({
        items: { data: [{ current_period_start: 100 }, { current_period_start: 101 }] },
      }),
    ).toBeNull();
  });
});
