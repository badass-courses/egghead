import { expect, it } from "vitest";
import {
  matchesTeamVolumePrice,
  parseTeamSelection,
  quoteTeam,
  teamOrderKey,
} from "@egghead/core/team-offer";
import { MAX_TEAM_SEATS, MIN_TEAM_SEATS } from "../../src/subscriptions/team-contracts";
import { verifiedVolumePrice } from "../../src/subscriptions/volume-price";

// Independent per-seat cents from the team checkout design, in Stripe tier order.
const offers = [
  ["monthly", "month", 1, [2500, 2300, 2200, 2100, 1800, 1600, 1300]],
  ["quarterly", "month", 3, [7000, 6600, 6300, 5900, 5200, 4500, 3800]],
  ["annual", "year", 1, [15000, 14200, 13500, 12700, 11200, 9700, 8200]],
] as const;
const ends = [4, 9, 29, 49, 79, 99, null] as const;
const selection = { interval: "annual", quantity: 5 };
const server = { mode: "test", pinnedPrice: "price_annual", country: "US" };

function annual(quantity = 5) {
  const quote = quoteTeam({ ...selection, quantity }, server);
  if (!quote) throw new Error("Expected annual quote");
  return quote;
}

it("uses the team seat limits and preserves the annual price drop at 100", () => {
  expect([MIN_TEAM_SEATS, MAX_TEAM_SEATS]).toEqual([2, 100]);
  expect(annual(5).totalCents).toBe(71000);
  expect(annual(99).totalCents).toBe(960300);
  expect(annual(100).totalCents).toBe(820000);
});

for (const [interval, period, count, cents] of offers) {
  const facts = { ...server, pinnedPrice: `price_${interval}` };
  const price = {
    id: facts.pinnedPrice,
    product: "prod_fixture",
    active: true,
    livemode: false,
    type: "recurring",
    currency: "usd",
    billing_scheme: "tiered",
    tiers_mode: "volume",
    unit_amount: null,
    transform_quantity: null,
    recurring: {
      interval: period,
      interval_count: count,
      usage_type: "licensed",
      trial_period_days: null,
    },
    tiers: cents.map((unit_amount, i) => ({
      up_to: ends[i],
      unit_amount,
      unit_amount_decimal: `${unit_amount}.00`,
      flat_amount: 0,
      flat_amount_decimal: "0.00",
    })),
  };

  it.each(Array.from({ length: 99 }, (_, i) => i + 2))(
    `quotes every seat at the ${interval} rate for %i seats`,
    (quantity) => {
      const band = ends.findIndex((end) => end === null || quantity <= end);
      const unitCents = cents[band];
      if (!unitCents) throw new Error("Missing fixture rate");
      const quote = quoteTeam({ interval, quantity }, facts);
      expect(quote).toEqual({
        version: 1,
        site: "egghead.io",
        ...facts,
        product: "egghead-pro",
        localPrice: `egghead-pro-${interval}`,
        interval,
        quantity,
        currency: "usd",
        unitCents,
        totalCents: quantity * unitCents,
        discount: "none",
      });
      const query = new URLSearchParams({ interval, quantity: String(quantity) });
      expect(quoteTeam(query, facts)).toEqual(quote);
    },
  );

  it(`verifies the same ${interval} tiers as web, including every unused tier`, () => {
    const quote = quoteTeam({ interval, quantity: 2 }, facts);
    if (!quote) throw new Error("Expected team quote");
    const matches = (raw: unknown) => matchesTeamVolumePrice(raw, quote, price.product);
    expect(verifiedVolumePrice(price).cadence).toBe(interval);
    expect(matches(price)).toBe(true);
    expect(matchesTeamVolumePrice(price, quote, "other")).toBe(false);
    expect(matchesTeamVolumePrice(price, { ...quote, totalCents: 1 }, price.product)).toBe(false);
    expect(matches(null)).toBe(false);
    for (const change of [
      { id: "other" },
      { product: "other" },
      { active: false },
      { livemode: true },
      { type: "one_time" },
      { currency: "eur" },
      { billing_scheme: "per_unit" },
      { tiers_mode: "graduated" },
      { unit_amount: 100 },
      { unit_amount_decimal: "0.01" },
      { transform_quantity: { divide_by: 2, round: "up" } },
      { tiers: undefined },
      { tiers: price.tiers.slice(1) },
      { tiers: [...price.tiers, null] },
      { tiers: price.tiers.toReversed() },
      { recurring: null },
      ...[
        { interval: "week" },
        { interval_count: 6 },
        { interval: "month", interval_count: interval === "monthly" ? 3 : 1 },
        { usage_type: "metered" },
        { trial_period_days: 7 },
      ].map((patch) => ({ recurring: { ...price.recurring, ...patch } })),
    ])
      expect(matches({ ...price, ...change })).toBe(false);

    for (const tier of price.tiers) {
      for (const patch of [
        { up_to: 100 },
        { unit_amount: tier.unit_amount + 1 },
        { unit_amount: tier.unit_amount + 0.5 },
        { unit_amount_decimal: `${tier.unit_amount}.0001` },
        { unit_amount_decimal: tier.unit_amount },
        { flat_amount: 1 },
        { flat_amount_decimal: "0.001" },
      ]) {
        const tiers = price.tiers.map((row) => (row === tier ? { ...row, ...patch } : row));
        expect(matches({ ...price, tiers })).toBe(false);
      }
    }
  });
}

it("rejects missing, ambiguous and out-of-range quantities without coercion or fallback", () => {
  for (const quantity of [
    1,
    0,
    -1,
    101,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER,
    "1",
    "0",
    "-2",
    "101",
    "99999999999999999999",
    "",
    "02",
    "+2",
    " 2",
    "2 ",
    "2\n",
    "2.0",
    "2.1",
    "0x2",
    "2e0",
    "2,2",
    null,
    undefined,
    true,
    [2],
    ["2", "2"],
    {},
  ])
    expect(quoteTeam({ ...selection, quantity }, server)).toBeNull();
  for (const input of [null, undefined, {}, { interval: "monthly" }, { quantity: 5 }, [selection]])
    expect(parseTeamSelection(input)).toBeNull();
  for (const interval of ["year", "Annual", "semiannual", "", null, ["annual"], "toString"])
    expect(parseTeamSelection({ interval, quantity: 5 })).toBeNull();
});

it("refuses duplicate fields even when both values agree", () => {
  for (const [name, value] of [
    ["quantity", "5"],
    ["quantity", "6"],
    ["interval", "annual"],
    ["coupon", ""],
  ] as const) {
    for (const input of [new FormData(), new URLSearchParams()]) {
      input.append("interval", "annual");
      input.append("quantity", "5");
      expect(parseTeamSelection(input)).toEqual(selection);
      input.append(name, value);
      expect(parseTeamSelection(input)).toBeNull();
    }
  }
});

it("rejects extra buyer or server fields, including individual offers and posted amounts", () => {
  for (const extra of [
    { discount: "none" },
    { discount: undefined },
    { discounts: [] },
    { coupon: "" },
    { ppp: false },
    { sale: true },
    { promotion_code: "sale" },
    { credit: 1 },
    { selection: "ppp" },
    { selection: { _tag: "FullPrice" } },
    { coupon: "sale", ppp: true },
    { egghead_discount: "sale" },
    { currency: "eur" },
    { totalCents: 71000 },
    { unitCents: 1 },
    { trial: true },
    { unknown: null },
  ]) {
    expect(quoteTeam({ ...selection, ...extra }, server)).toBeNull();
    expect(quoteTeam(selection, { ...server, ...extra })).toBeNull();
  }
  for (const patch of [
    { mode: "other" },
    { country: "us" },
    { pinnedPrice: "" },
    { pinnedPrice: "other" },
  ])
    expect(quoteTeam(selection, { ...server, ...patch })).toBeNull();
});

it("binds the immutable canonical quote to a known SHA-256 digest independent of input order", () => {
  const quote = annual();
  expect(Object.isFrozen(quote)).toBe(true);
  const key = teamOrderKey(quote);
  expect(key).toBe("50987418ef23ec48f133f9dae8ff9d2c95438057ee1a15c0a86158c6161ef015");
  expect(teamOrderKey(Object.fromEntries(Object.entries(quote).toReversed()))).toBe(key);
  for (const changed of [
    annual(6),
    { ...quote, country: "CA" },
    { ...quote, pinnedPrice: "price_replacement" },
    { ...quote, mode: "live" },
    quoteTeam({ interval: "monthly", quantity: 5 }, { ...server, pinnedPrice: "price_monthly" }),
  ])
    expect(teamOrderKey(changed)).not.toBe(key);
});

it("never hashes inconsistent terms or a quote with a discount attached", () => {
  for (const patch of [
    { version: 2 },
    { site: "other" },
    { product: "gift" },
    { localPrice: "egghead-pro-monthly" },
    { quantity: "5" },
    { quantity: 1 },
    { quantity: 6 },
    { interval: "quarterly" },
    { currency: "cad" },
    { totalCents: 71000.1 },
    { unitCents: 14201 },
    { totalCents: 70999 },
    { discount: "sale" },
    { discount: undefined },
    { coupon: "gift" },
    { ppp: true },
    { egghead_discount: "sale" },
  ])
    expect(() => teamOrderKey({ ...annual(), ...patch })).toThrow("Invalid team quote");
});
