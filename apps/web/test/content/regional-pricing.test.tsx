import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getPPPDiscountPercent } from "@coursebuilder/commerce/parity-coupon";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../src/app/pricing/actions", () => ({
  startSubscriptionCheckout: vi.fn(),
  startNativeSignup: vi.fn(),
}));
import {
  SubscriptionOptions,
  type SubscriptionOption,
} from "../../src/app/pricing/subscription-options";
import { pricesFor } from "../../src/subscriptions/discount-pricing";

const percentOff = Math.round(getPPPDiscountPercent("IN") * 100);
const ppp = {
  selection: "ppp",
  interval: "annual",
  coupon: "synthetic_ppp",
  duration: { kind: "forever" },
  expiresAt: null,
  amount: { percentOff },
};
const once = { kind: "once" };
const forever = { kind: "forever" };
const sale = (amountOffCents: number, duration: object = forever) => ({
  selection: "sale",
  interval: "annual",
  coupon: "synthetic_sale",
  duration,
  expiresAt: null,
  amount: { amountOffCents },
});
let offers: object[] = [];
const catalog = (...rows: object[]) => {
  offers = rows;
};

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  catalog(ppp);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("offers a country's lower price beside the usual one, picked or not", () => {
  const offered = pricesFor({}, "annual", "IN", offers);
  expect(offered).toMatchObject({
    discount: null,
    regional: { selection: "ppp", country: "India", percentOff, duration: { kind: "forever" } },
  });
  // A link that already picked it shows the same two prices.
  expect(pricesFor({ ppp: "1" }, "annual", "IN", offers)).toEqual(offered);
});

it.each([
  ["a country without one", {}, "annual", "US"],
  ["a plan without one", {}, "monthly", "IN"],
  ["an unknown country", {}, "annual", "ZZ"],
  ["a coupon", { coupon: "SAVE" }, "annual", "IN"],
] as const)("offers nothing for %s", (_, query, interval, country) => {
  expect(pricesFor(query, interval, country, offers).regional).toBeNull();
});

it("still says a regional link doesn't work where there is no regional price", () => {
  expect(pricesFor({ ppp: "1" }, "annual", "US", offers)).toEqual({
    discount: "unavailable",
    regional: null,
  });
});

it("keeps the usual price of a plan without one after picking it for another", () => {
  expect(pricesFor({ ppp: "1" }, "monthly", "IN", offers)).toEqual({
    discount: null,
    regional: null,
  });
  // During a sale that is the sale price.
  catalog(ppp, { ...sale(100), interval: "monthly" });
  expect(pricesFor({ ppp: "1" }, "monthly", "IN", offers)).toMatchObject({
    discount: { selection: "sale" },
    regional: null,
  });
  // A broken link stays one.
  expect(pricesFor({ ppp: "2" }, "monthly", "IN", offers).discount).toBe("unavailable");
});

it("is offered during a lasting sale only when it costs less", () => {
  catalog(ppp, sale(100));
  expect(pricesFor({}, "annual", "IN", offers)).toMatchObject({
    discount: { selection: "sale" },
    regional: { selection: "ppp" },
  });
  catalog(ppp, sale(14_900));
  expect(pricesFor({}, "annual", "IN", offers)).toMatchObject({
    discount: { selection: "sale" },
    regional: null,
  });
});

it.each([
  ["the first payment", once],
  ["three months", { kind: "repeating", months: 3 }],
])("is offered beside a cheaper sale for %s, and stays picked", (_, duration) => {
  catalog(ppp, sale(14_900, duration));
  const offered = pricesFor({}, "annual", "IN", offers);
  expect(offered).toMatchObject({
    discount: { selection: "sale", total: 100, duration },
    regional: { selection: "ppp", duration: forever },
  });
  expect(pricesFor({ ppp: "1" }, "annual", "IN", offers)).toEqual(offered);
  // The sale as usual, with the box under it.
  const page = render({ option: offered });
  expect(page).toContain('name="discountSelection" value="sale"');
  expect(page).toContain("Use the regional price");
  const picked = render({ option: offered, picked: true });
  expect(picked).toContain('name="discountSelection" value="ppp"');
  expect(picked).toContain(`name="quotedCents" value="${offered.regional?.total}"`);
});

it("keeps a picked regional price without a box when a sale is cheaper only at first", () => {
  // The country has a price but no name to show, so there is no box to go back to.
  catalog(ppp, sale(14_900, once));
  vi.spyOn(Intl.DisplayNames.prototype, "of").mockReturnValue(undefined);
  expect(pricesFor({ ppp: "1" }, "annual", "IN", offers)).toMatchObject({
    discount: { selection: "ppp" },
    regional: null,
  });
});

it("shows a lasting sale that costs less to someone who picked the regional price", () => {
  catalog(ppp, sale(14_900));
  expect(pricesFor({ ppp: "1" }, "annual", "IN", offers)).toMatchObject({
    discount: { selection: "sale", total: 100 },
    regional: null,
  });
  // At the same price they keep what they picked.
  catalog(ppp, sale(150 * percentOff));
  expect(pricesFor({ ppp: "1" }, "annual", "IN", offers)).toMatchObject({
    discount: { selection: "ppp" },
    regional: null,
  });
});

function render(
  props: { picked?: boolean; signedIn?: boolean; closed?: boolean; option?: object } = {},
) {
  const option: SubscriptionOption = {
    productId: "egghead-pro",
    priceId: "egghead-pro-annual",
    volume: "annual",
    name: "egghead Pro",
    description: null,
    currency: "usd",
    price: "$150",
    unitAmount: 150,
    billingInterval: "year",
    intervalCount: 1,
    label: "Yearly",
    ...pricesFor({}, "annual", "IN", offers),
    ...props.option,
  };
  return renderToStaticMarkup(
    <SubscriptionOptions
      checkoutAvailable={!props.closed}
      configured
      defaultPriceId={option.priceId}
      individual
      options={[option]}
      regionalPicked={props.picked ?? false}
      signedIn={props.signedIn ?? true}
    />,
  );
}
const total = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: (150 * (100 - percentOff)) % 100 === 0 ? 0 : 2,
}).format((150 * (100 - percentOff)) / 100);

it("charges the usual price until the buyer picks the regional one", () => {
  const html = render();
  expect(html).toContain("in India.");
  expect(html).toContain(`The regular price for one person is ${percentOff}% lower there.`);
  expect(html).toContain("$150");
  expect(html).not.toContain("discountSelection");
  expect(html).not.toContain('checked="" class="size-5');
});

it("sends the regional price with its key once picked", () => {
  const html = render({ picked: true });
  const { regional } = pricesFor({}, "annual", "IN", offers);
  expect(html).toContain(total);
  expect(html).toContain('name="discountSelection" value="ppp"');
  expect(html).toContain(`name="discountKey" value="${regional?.key}"`);
  expect(html).toContain(`name="quotedCents" value="${regional?.total}"`);
  expect(html).toContain('name="quantity" value="1"');
});

it("keeps the pick through sign-in", () => {
  expect(render({ picked: true, signedIn: false })).toContain(encodeURIComponent("&ppp=1"));
  expect(render({ signedIn: false })).not.toContain(encodeURIComponent("&ppp=1"));
});

it("says nothing where there is no regional price", () => {
  const html = render({ picked: true, option: { discount: null, regional: null } });
  expect(html).not.toMatch(/regional|It looks like/);
  expect(html).not.toContain("discountSelection");
});

it("lets them buy a plan without one after picking it for another", () => {
  const html = render({ picked: true, option: pricesFor({ ppp: "1" }, "monthly", "IN", offers) });
  expect(html).not.toContain("unavailable");
  expect(html).not.toContain("discountSelection");
  expect(html).toContain('name="quotedCents" value="15000"');
  expect(html).toContain('type="submit"');
});

it("offers nothing while memberships are closed", () => {
  const html = render({ picked: true, closed: true });
  expect(html).toContain("New memberships are closed.");
  expect(html).not.toMatch(/regional|It looks like/);
  expect(html).toContain("$150");
});
