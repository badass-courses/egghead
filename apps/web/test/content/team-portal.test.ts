import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import { afterEach, expect, it, vi } from "vitest";
import { teamPortal, refreshTeamBilling } from "../../src/subscriptions/team-portal";
const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  owns: vi.fn(),
  reconcile: vi.fn(),
  create: vi.fn(),
}));
vi.mock("../../src/subscriptions/billing", () => ({ getStripeMembershipForUser: mocks.read }));
vi.mock("../../src/subscriptions/store", () => ({ getSubscriptionStore: () => mocks }));
vi.mock("../../src/subscriptions/write-policy", () => ({ assertTeamWritesAllowed: vi.fn() }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "http://localhost:3398",
}));
const team = {
  id: "team",
  ownerId: "owner",
  signedTestTeam: true,
  stripeSubscriptionId: "plan",
  ownerHasSeat: false,
  availableSeats: 2,
  usedSeats: 6,
  totalSeats: 8,
  capacityReviewRequired: false,
  capacityAccessKept: false,
  inviteKey: null,
  members: [],
  productName: "Team",
};
const back = "http://localhost:3398/team?billing=return";
const url = "https://billing.stripe.com/test";
function setup() {
  vi.stubEnv("EGGHEAD_TEAM_PORTAL_CONFIGURATION", "profile");
  const quote = quoteTeam(
    { interval: "annual", quantity: 8 },
    { country: "US", mode: "test", pinnedPrice: "price_annual" },
  );
  if (!quote) throw new Error("Missing quote");
  const price = {
    id: quote.pinnedPrice,
    product: "product",
    active: true,
    livemode: false,
    type: "recurring",
    currency: "usd",
    billing_scheme: "tiered",
    tiers_mode: "volume",
    unit_amount: null,
    transform_quantity: null,
    recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
    tiers: [15000, 14200, 13500, 12700, 11200, 9700, 8200].map((unit_amount, i) => ({
      unit_amount,
      up_to: [4, 9, 29, 49, 79, 99, null][i],
    })),
  };
  const tags = {
    userId: "owner",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    site: "egghead.io",
  };
  const customer = {
    id: "customer",
    livemode: false,
    metadata: { ...tags, egghead_owner_timeline: "cb@0", egghead_owner_generation: "1" },
  };
  const sub = {
    id: "plan",
    customer: "customer",
    livemode: false,
    status: "active",
    current_period_end: 2000000000,
    collection_method: "charge_automatically",
    items: { data: [{ price, quantity: 5 }], has_more: false },
    metadata: {
      ...tags,
      organizationId: "org",
      bulk: "true",
      productId: quote.product,
      priceId: quote.localPrice,
      stripePriceId: price.id,
      egghead_team: "team-volume-v1",
      orderKey: teamOrderKey(quote),
      quantity: "8",
      country: "US",
      egghead_checkout_id: crypto.randomUUID(),
    },
  };
  const history = { has_more: false, data: [sub] };
  const off = { enabled: false };
  const bounds = { enabled: true, minimum: 2, maximum: 100 };
  const updates = {
    enabled: true,
    default_allowed_updates: ["quantity"],
    proration_behavior: "always_invoice",
    billing_cycle_anchor: "unchanged",
    schedule_at_period_end: { conditions: [] },
    products: [{ product: price.product, prices: [price.id], adjustable_quantity: bounds }],
  };
  const config = {
    id: "profile",
    active: true,
    is_default: false,
    livemode: false,
    default_return_url: back,
    metadata: { egghead_portal: "team-quantity-v1" },
    login_page: off,
    features: {
      payment_method_update: { enabled: true },
      customer_update: off,
      invoice_history: off,
      subscription_cancel: off,
      subscription_update: updates,
    },
  };
  const stripe = {
    customers: { retrieve: async () => customer },
    subscriptions: { list: async () => history },
    prices: { retrieve: async () => price },
    billingPortal: {
      configurations: { retrieve: async () => config },
      sessions: { create: mocks.create },
    },
  };
  const fields = {
    teamActivated: true,
    teamCheckout: { version: 1, origin: "signed", quote },
    ownerId: "owner",
  };
  mocks.read.mockResolvedValue({
    organizationId: "org",
    productId: quote.product,
    stripeSubscription: sub,
    fields,
    paymentsAdapter: { stripe },
  });
  mocks.owns.mockResolvedValue(true);
  mocks.create.mockResolvedValue({
    livemode: false,
    customer: "customer",
    configuration: "profile",
    flow: { type: "subscription_update", subscription_update: { subscription: "plan" } },
    url,
  });
  return { config, customer, history, sub, price, bounds, updates, fields };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("only opens a pinned update session after rechecking the billing-only owner", async () => {
  setup();
  expect(await teamPortal(team, false)).toBe(true);
  expect(mocks.create).not.toHaveBeenCalled();
  expect(await teamPortal(team, true)).toBe(url);
  expect(mocks.create).toHaveBeenCalledWith({
    customer: "customer",
    configuration: "profile",
    return_url: back,
    flow_data: {
      type: "subscription_update",
      subscription_update: { subscription: "plan" },
      after_completion: { type: "redirect", redirect: { return_url: back } },
    },
  });
});
it("uses the current Stripe quantity on return even after portal rollback", async () => {
  setup();
  vi.stubEnv("EGGHEAD_TEAM_PORTAL_CONFIGURATION", "");
  mocks.reconcile.mockResolvedValue({ status: "applied" });
  expect(await refreshTeamBilling(team)).toBe(true);
  expect(mocks.reconcile).toHaveBeenCalledWith(
    expect.objectContaining({ seats: 5, stripeSubscriptionId: "plan", seatsReported: true }),
    { owner: "cb", stripeCustomerId: "customer" },
    { id: team.id, ownerId: team.ownerId },
  );
  mocks.read.mockRejectedValue(new Error("offline"));
  expect(await refreshTeamBilling(team)).toBe(false);
});
const unsafe: Record<string, (f: ReturnType<typeof setup>) => void> = {
  guest: ({ fields }) => {
    fields.teamCheckout.origin = "guest";
  },
  individual: ({ sub }) => {
    sub.metadata.bulk = "false";
  },
  legacy: ({ sub }) => {
    sub.metadata.egghead_owner = "rails";
  },
  foreign: ({ customer }) => {
    customer.metadata.userId = "other";
  },
  shared: ({ history, sub }) => history.data.push({ ...sub, id: "other" }),
  truncated: ({ history }) => {
    history.has_more = true;
  },
  live: ({ sub }) => {
    sub.livemode = true;
  },
  metered: ({ price }) => {
    price.recurring.usage_type = "metered";
  },
  graduated: ({ price }) => {
    price.tiers_mode = "graduated";
  },
  scheduled: ({ sub }) => Object.assign(sub, { schedule: "later" }),
  multi: ({ sub, price }) => sub.items.data.push({ price, quantity: 3 }),
  default: ({ config }) => {
    config.is_default = true;
  },
  unbounded: ({ bounds }) => {
    bounds.maximum = 101;
  },
  switching: ({ updates }) => updates.default_allowed_updates.push("price"),
  unknown: ({ config }) => Object.assign(config.features, { other: { enabled: true } }),
  ownership: () => mocks.owns.mockResolvedValue(false),
};
it.each(Object.entries(unsafe))("refuses %s before creating any session", async (_, change) => {
  change(setup());
  expect(await teamPortal(team, true)).toBeNull();
  expect(mocks.create).not.toHaveBeenCalled();
});
