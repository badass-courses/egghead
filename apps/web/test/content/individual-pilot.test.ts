import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { afterEach, expect, it, vi } from "vitest";

const writer = vi.hoisted(() => ({ production: false, portal: vi.fn() }));
vi.mock("../../src/subscriptions/production", () => ({
  productionWriterRequested: () => writer.production,
}));
vi.mock("../../src/subscriptions/builder-payments", () => ({ builderPortal: writer.portal }));
import {
  hasOverlappingBilling,
  isIndividualSelection,
  isMembershipCustomer,
  membershipPortal,
  membershipPortalConfiguration,
} from "../../src/subscriptions/pilot";
import { cbBornCustomerMetadata } from "@egghead/core/owner-timeline";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";

const details = {
  site: "egghead.io",
  userId: "account",
  egghead_owner: "cb",
  egghead_checkout: "membership-v1",
  egghead_checkout_id: "17db1a21-a351-4e5e-b19e-bfed82063ef4",
  productId: "egghead-pro",
};
const customer = {
  id: "cus_new",
  livemode: true,
  metadata: { ...details, ...cbBornCustomerMetadata() },
};
const plan = {
  id: "sub_new",
  livemode: true,
  status: "active",
  customer: customer.id,
  metadata: details,
  items: {
    data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_example" } }],
    has_more: false,
  },
};
const config = {
  id: "bpc_egghead",
  livemode: true,
  active: true,
  is_default: false,
  default_return_url: "https://egghead-web.vercel.app/profile",
  metadata: { egghead_portal: "egghead-individual-v1" },
  features: {
    customer_update: { enabled: false },
    invoice_history: { enabled: false },
    subscription_update: { enabled: false },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
  },
};
const returnUrl = "https://egghead-web.vercel.app/profile";
function fixture(origin = "https://egghead-web.vercel.app") {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  vi.stubEnv("SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION", config.id);
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const list = vi.fn().mockResolvedValue({ data: [{ id: "old" }], has_more: false });
  const search = vi.fn().mockResolvedValue({ data: [], has_more: false });
  const subscriptions = vi.fn().mockResolvedValue({ data: [plan], has_more: false });
  const read = vi.fn().mockResolvedValue(customer);
  const settings = vi.fn().mockResolvedValue(config);
  const open = vi.fn().mockResolvedValue({
    url: "https://billing.stripe.com/p/session/synthetic",
    customer: customer.id,
    livemode: true,
    configuration: config.id,
  });
  Object.assign(stripe.customers, { list, search, retrieve: read });
  Object.assign(stripe.subscriptions, { list: subscriptions });
  Object.assign(stripe.billingPortal.configurations, { retrieve: settings });
  Object.assign(stripe.billingPortal.sessions, { create: open });
  return {
    stripe,
    list,
    search,
    subscriptions,
    read,
    settings,
    open,
    portal: () => membershipPortal(stripe, customer.id, plan.id, "account"),
  };
}
afterEach(() => vi.unstubAllEnvs());
it("only allows a deliberate individual election", () => {
  expect(isIndividualSelection("individual", 1)).toBe(true);
  for (const value of [undefined, 0, "1", 2, 5, 101])
    expect(isIndividualSelection("individual", value)).toBe(false);
  expect(isIndividualSelection("team", 1)).toBe(false);
  expect(isIndividualSelection(undefined, 1)).toBe(false);
});
it("only opens a dedicated portal for this buyer and their single stamped purchase", async () => {
  const { portal, open, settings, subscriptions } = fixture();
  expect(await portal()).toMatch(/^https:\/\/billing\.stripe\.com\//);
  expect(open).toHaveBeenCalledWith({
    customer: customer.id,
    configuration: config.id,
    return_url: returnUrl,
  });
  expect(settings).toHaveBeenCalledWith(config.id);
  await Promise.all(
    [
      { site: "other" },
      { userId: "other" },
      { client_id: "another" },
      { egghead_owner: "rails" },
      { egghead_owner_timeline: "rails@0" },
      { egghead_owner_generation: "2" },
      { egghead_checkout: "old" },
    ].map(async (patch) => {
      const api = fixture();
      const metadata = { ...customer.metadata, ...patch };
      expect(isMembershipCustomer(metadata, "account")).toBe(false);
      api.read.mockResolvedValueOnce({ ...customer, metadata });
      expect(await api.portal()).toBeNull();
    }),
  );
  await Promise.all(
    [
      { ...plan, id: "second" },
      { ...plan, id: "another", status: "canceled", metadata: {} },
    ].map(async (other) => {
      const api = fixture();
      api.subscriptions.mockResolvedValueOnce({ data: [plan, other], has_more: false });
      expect(await api.portal()).toBeNull();
    }),
  );
  subscriptions.mockResolvedValueOnce({ data: [plan], has_more: true });
  expect(await portal()).toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
});
it("refuses a default, inactive, immediate-cancel or plan-changing portal", async () => {
  await Promise.all(
    [
      { active: false },
      { is_default: true },
      { livemode: false },
      { id: "bpc_other" },
      ...["customer_update", "invoice_history", "subscription_update"].map((k) => ({
        features: { ...config.features, [k]: { enabled: true } },
      })),
      {
        features: {
          ...config.features,
          subscription_cancel: { enabled: true, mode: "immediately" },
        },
      },
      { metadata: {} },
      { default_return_url: "https://other.invalid/profile" },
      {
        features: {
          ...config.features,
          subscription_cancel: {
            ...config.features.subscription_cancel,
            proration_behavior: "create_prorations",
          },
        },
      },
      { features: { ...config.features, payment_method_update: { enabled: false } } },
    ].map(async (patch) => {
      const { stripe, settings, open } = fixture();
      settings.mockResolvedValueOnce({ ...config, ...patch });
      await expect(membershipPortalConfiguration(stripe)).rejects.toThrow("Unsafe");
      expect(open).not.toHaveBeenCalled();
    }),
  );
});
it.each(["active", "trialing", "past_due", "unpaid", "incomplete", "paused", "canceled"])(
  "blocks another %s Egghead subscription, including legacy mixed-case email",
  async (status) => {
    const { stripe, subscriptions, search, list } = fixture();
    list.mockResolvedValue({ data: [], has_more: false });
    search.mockResolvedValue({ data: [{ id: "old" }], has_more: false });
    subscriptions.mockResolvedValue({ data: [{ ...plan, status, metadata: {} }], has_more: false });
    expect(await hasOverlappingBilling(stripe, "Buyer@Example.test")).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenCalledWith({ query: 'email:"buyer@example.test"', limit: 25 });
    expect(subscriptions).toHaveBeenCalledWith({ customer: "old", status: "all", limit: 100 });
  },
);
it("checks known customer ids and never assumes an incomplete or failed search is clear", async () => {
  const { stripe, subscriptions, list } = fixture();
  const run = () => hasOverlappingBilling(stripe, "buyer@example.test", customer.id);
  list.mockResolvedValue({ data: [], has_more: false });
  expect(await run()).toBe(true);
  subscriptions.mockResolvedValue({ data: [{ ...plan, status: "canceled" }], has_more: false });
  expect(await run()).toBe(true);
  subscriptions.mockResolvedValue({
    data: [{ ...plan, status: "incomplete_expired" }],
    has_more: false,
  });
  expect(await run()).toBe(false);
});
it("checks for another payment after the buyer returns and ignores only the matching purchase", async () => {
  const { stripe, subscriptions, list } = fixture();
  list.mockResolvedValue({ data: [], has_more: false });
  const run = () => hasOverlappingBilling(stripe, "buyer@example.test", customer.id, plan.id);
  expect(await run()).toBe(false);
  subscriptions.mockResolvedValueOnce({
    data: [plan, { ...plan, id: "sub_other" }],
    has_more: false,
  });
  expect(await run()).toBe(true);
  subscriptions.mockResolvedValueOnce({
    data: [{ ...plan, customer: "cus_other" }],
    has_more: false,
  });
  expect(await run()).toBe(true);
  subscriptions.mockResolvedValueOnce({ data: [], has_more: false });
  await expect(run()).rejects.toThrow("not visible yet");
  list.mockResolvedValueOnce({ data: [{ id: "old" }], has_more: false });
  subscriptions.mockResolvedValueOnce({ data: [plan], has_more: false }).mockResolvedValueOnce({
    data: [{ ...plan, id: "sub_rails", customer: "old", metadata: {} }],
    has_more: false,
  });
  expect(await run()).toBe(true);
});
it.each(["list", "search", "subscriptions"] as const)(
  "treats an incomplete %s as a conflict",
  async (operation) => {
    const api = fixture();
    const method = api[operation];
    const run = () => hasOverlappingBilling(api.stripe, "buyer@example.test", customer.id);
    api.subscriptions.mockResolvedValue({ data: [], has_more: false });
    method.mockResolvedValueOnce({ data: [], has_more: true });
    expect(await run()).toBe(true);
    method.mockRejectedValueOnce(Error("outage"));
    await expect(run()).rejects.toThrow("outage");
  },
);

it("requires the dedicated apex profile and exact return URL together", async () => {
  const { portal, open, settings } = fixture("https://egghead.io");
  const apex = {
    ...config,
    default_return_url: "https://egghead.io/profile",
    metadata: { egghead_portal: "egghead-individual-apex-v1" },
  };
  const invalid = [
    config,
    { ...apex, metadata: config.metadata },
    { ...apex, default_return_url: config.default_return_url },
  ];
  await Promise.all(
    invalid.map(async (bad) => {
      const attempt = fixture("https://egghead.io");
      attempt.settings.mockResolvedValueOnce(bad);
      await expect(membershipPortalConfiguration(attempt.stripe)).rejects.toThrow(
        "Unsafe membership portal",
      );
    }),
  );
  settings.mockResolvedValueOnce(apex);
  await portal();
  expect(open).toHaveBeenCalledWith({
    customer: customer.id,
    configuration: config.id,
    return_url: apex.default_return_url,
  });
});
const cancelFlow = (subscription: string) => ({
  type: "subscription_cancel",
  subscription_cancel: { subscription },
});
const portalSession = {
  url: "https://billing.stripe.com/p/session/synthetic",
  customer: customer.id,
  livemode: true,
  configuration: config.id,
};
it("opens the cancel deep link for a past_due plan and reads the flow back", async () => {
  const { stripe, open } = fixture();
  open.mockResolvedValueOnce({ ...portalSession, flow: cancelFlow(plan.id) });
  expect(await membershipPortal(stripe, customer.id, plan.id, "account", "cancel")).toBe(
    portalSession.url,
  );
  expect(open).toHaveBeenCalledWith({
    customer: customer.id,
    configuration: config.id,
    return_url: returnUrl,
    flow_data: {
      type: "subscription_cancel",
      subscription_cancel: { subscription: plan.id },
      after_completion: { type: "redirect", redirect: { return_url: returnUrl } },
    },
  });
});
it.each([
  ["no cancel flow", "cancel" as const, null],
  ["a cancel flow for another plan", "cancel" as const, cancelFlow("sub_other")],
  // A plain session that comes back as a flow is not the session asked for.
  ["a plain request answered with a flow", undefined, cancelFlow(plan.id)],
])("refuses a portal session read back with %s", async (_, flow, readback) => {
  const { stripe, open } = fixture();
  open.mockResolvedValueOnce({ ...portalSession, flow: readback });
  expect(await membershipPortal(stripe, customer.id, plan.id, "account", flow)).toBeNull();
});
it("asks the production builder for the cancel flow and nothing else", async () => {
  const { stripe, open } = fixture();
  writer.production = true;
  writer.portal.mockResolvedValue(portalSession.url);
  try {
    await membershipPortal(stripe, customer.id, plan.id, "account", "cancel");
    await membershipPortal(stripe, customer.id, plan.id, "account");
  } finally {
    writer.production = false;
  }
  expect(writer.portal.mock.calls).toEqual([
    [
      {
        action: "portal",
        customerId: customer.id,
        subscriptionId: plan.id,
        userId: "account",
        flow: "cancel",
      },
    ],
    [{ action: "portal", customerId: customer.id, subscriptionId: plan.id, userId: "account" }],
  ]);
  expect(open).not.toHaveBeenCalled();
});
