import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const writer = vi.hoisted(() => ({ production: false, portal: vi.fn() }));
vi.mock("../../src/subscriptions/production", () => ({
  productionWriterRequested: () => writer.production,
}));
vi.mock("../../src/subscriptions/builder-payments", () => ({ builderPortal: writer.portal }));
import {
  billingOverlap,
  EndedPlanUnreadError,
  hasOverlappingBilling,
  MissingCustomerError,
  strictBilling,
  isIndividualSelection,
  isMembershipCustomer,
  membershipPortal,
  membershipPortalConfiguration,
  openPortalSession,
} from "../../src/subscriptions/pilot";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import { cbBornCustomerMetadata } from "@egghead/core/owner-timeline";
import {
  hostedSignupCheckout,
  MEMBERSHIP_ORIGIN,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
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
/** The past_due cancel profile: cancels immediately, asks nothing, offers nothing else. */
const cancelConfig = {
  ...config,
  id: "bpc_cancel",
  metadata: { egghead_portal: "egghead-individual-cancel-v1" },
  features: {
    ...config.features,
    payment_method_update: { enabled: false },
    subscription_cancel: {
      enabled: true,
      mode: "immediately",
      proration_behavior: "none",
      cancellation_reason: { enabled: false, options: ["too_expensive"] },
    },
  },
};
const returnUrl = "https://egghead-web.vercel.app/profile";
function fixture(origin = "https://egghead-web.vercel.app") {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  vi.stubEnv("SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION", config.id);
  vi.stubEnv("SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION", cancelConfig.id);
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const list = vi.fn().mockResolvedValue({ data: [{ id: "old" }], has_more: false });
  const search = vi.fn().mockResolvedValue({ data: [], has_more: false });
  const subscriptions = vi.fn().mockResolvedValue({ data: [plan], has_more: false });
  const read = vi.fn().mockResolvedValue(customer);
  const settings = vi.fn(
    async (id: string): Promise<object> => (id === cancelConfig.id ? cancelConfig : config),
  );
  const open = vi.fn().mockResolvedValue({
    url: "https://billing.stripe.com/p/session/synthetic",
    customer: customer.id,
    livemode: true,
    configuration: config.id,
  });
  Object.assign(stripe.customers, { list, search, retrieve: read });
  Object.assign(stripe.subscriptions, { list: subscriptions });
  const invoices = vi.fn().mockResolvedValue({ data: [], has_more: false });
  Object.assign(stripe.invoices, { list: invoices });
  Object.assign(stripe.billingPortal.configurations, { retrieve: settings });
  Object.assign(stripe.billingPortal.sessions, { create: open });
  return {
    stripe,
    list,
    search,
    subscriptions,
    invoices,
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
  "blocks another %s Egghead subscription without ended_at, including legacy mixed-case email",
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
    const lines = consoleLines();
    const run = () => hasOverlappingBilling(api.stripe, "buyer@example.test", customer.id);
    api.subscriptions.mockResolvedValue({ data: [], has_more: false });
    method.mockResolvedValueOnce({ data: [], has_more: true });
    expect(await run()).toBe(true);
    // Only the plan list has a line of its own.
    const plans = operation === "subscriptions";
    method.mockRejectedValueOnce(Error("outage"));
    await expect(run()).rejects.toThrow(plans ? "could not be read" : "outage");
    expect(lines.warn).toHaveBeenCalledTimes(plans ? 1 : 0);
  },
);

it("requires the dedicated apex profile and exact return URL together", async () => {
  const { portal, open, settings } = fixture("https://egghead.io");
  const apex = {
    ...config,
    default_return_url: "https://egghead.io/profile",
    metadata: { egghead_portal: "egghead-individual-apex-v1" },
    features: { ...config.features, invoice_history: { enabled: true } },
  };
  const invalid = [
    config,
    { ...apex, metadata: config.metadata },
    { ...apex, default_return_url: config.default_return_url },
    // The apex page shows past invoices; one that doesn't isn't the right page.
    { ...apex, features: config.features },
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
const cancelSession = {
  ...portalSession,
  configuration: cancelConfig.id,
  flow: cancelFlow(plan.id),
};
it("opens the cancel deep link for a past_due plan on the cancel profile and reads the flow back", async () => {
  const { stripe, open, settings } = fixture();
  open.mockResolvedValueOnce(cancelSession);
  expect(await membershipPortal(stripe, customer.id, plan.id, "account", "cancel")).toBe(
    portalSession.url,
  );
  expect(settings).toHaveBeenCalledWith(cancelConfig.id);
  expect(settings).not.toHaveBeenCalledWith(config.id);
  expect(open).toHaveBeenCalledWith({
    customer: customer.id,
    configuration: cancelConfig.id,
    return_url: returnUrl,
    flow_data: {
      type: "subscription_cancel",
      subscription_cancel: { subscription: plan.id },
      after_completion: { type: "redirect", redirect: { return_url: returnUrl } },
    },
  });
});
it("opens the cancel page at the apex, where only Manage shows past invoices", async () => {
  const { stripe, open, settings } = fixture("https://egghead.io");
  const apexCancel = {
    ...cancelConfig,
    default_return_url: "https://egghead.io/profile",
    metadata: { egghead_portal: "egghead-individual-apex-cancel-v1" },
  };
  settings.mockResolvedValue(apexCancel);
  open.mockResolvedValue(cancelSession);
  const cancel = () => membershipPortal(stripe, customer.id, plan.id, "account", "cancel");
  expect(await cancel()).toBe(portalSession.url);
  settings.mockResolvedValue({
    ...apexCancel,
    features: { ...cancelConfig.features, invoice_history: { enabled: true } },
  });
  await expect(cancel()).rejects.toThrow("Unsafe membership portal configuration");
});
it.each([
  ["no cancel flow", "cancel" as const, { ...cancelSession, flow: null }],
  [
    "a cancel flow for another plan",
    "cancel" as const,
    { ...cancelSession, flow: cancelFlow("sub_other") },
  ],
  [
    "a cancel on the Manage profile",
    "cancel" as const,
    { ...cancelSession, configuration: config.id },
  ],
  // A plain session that comes back as a flow is not the session asked for.
  [
    "a plain request answered with a flow",
    undefined,
    { ...portalSession, flow: cancelFlow(plan.id) },
  ],
  ["an unpinned session", undefined, { ...portalSession, configuration: "bpc_account_default" }],
  ["a test-mode session", undefined, { ...portalSession, livemode: false }],
])("refuses a portal session read back with %s", async (_, flow, readback) => {
  const { stripe, open } = fixture();
  open.mockResolvedValueOnce(readback);
  expect(await membershipPortal(stripe, customer.id, plan.id, "account", flow)).toBeNull();
});

// The past_due cancel must end collection of the failed renewal, which only an
// immediate cancel does (Stripe, subscription statuses: canceled). A cancel
// profile that cancels at period end, or offers anything else, never opens.
it.each([
  [
    "cancel at period end",
    {
      subscription_cancel: { ...cancelConfig.features.subscription_cancel, mode: "at_period_end" },
    },
  ],
  [
    "a proration",
    {
      subscription_cancel: {
        ...cancelConfig.features.subscription_cancel,
        proration_behavior: "create_prorations",
      },
    },
  ],
  [
    "cancel reasons asked",
    {
      subscription_cancel: {
        ...cancelConfig.features.subscription_cancel,
        cancellation_reason: { enabled: true },
      },
    },
  ],
  ["plan and quantity changes", { subscription_update: { enabled: true } }],
  ["card updates", { payment_method_update: { enabled: true } }],
  ["invoice history", { invoice_history: { enabled: true } }],
  ["customer updates", { customer_update: { enabled: true } }],
  [
    "cancel off",
    { subscription_cancel: { ...cancelConfig.features.subscription_cancel, enabled: false } },
  ],
  // A feature Stripe adds later must read back off.
  ["an unknown feature on", { subscription_pause: { enabled: true } }],
  ["an unknown feature without a flag", { subscription_pause: {} }],
])("refuses a cancel profile with %s", async (_, features) => {
  const { stripe, settings, open } = fixture();
  settings.mockResolvedValueOnce({
    ...cancelConfig,
    features: { ...cancelConfig.features, ...features },
  });
  await expect(membershipPortalConfiguration(stripe, "cancel")).rejects.toThrow("Unsafe");
  expect(open).not.toHaveBeenCalled();
});
it.each([
  ["the Manage label", { metadata: config.metadata }],
  ["the account default", { is_default: true }],
  ["another id", { id: "bpc_other" }],
  ["an inactive profile", { active: false }],
  ["a test-mode profile", { livemode: false }],
  ["another return URL", { default_return_url: "https://example.invalid/profile" }],
])("refuses a cancel profile with %s", async (_, patch) => {
  const { stripe, settings } = fixture();
  settings.mockResolvedValueOnce({ ...cancelConfig, ...patch });
  await expect(membershipPortalConfiguration(stripe, "cancel")).rejects.toThrow("Unsafe");
});

// The deploy and the env var aren't set together: until the cancel profile is
// pinned and reads back, only the cancel flow refuses. Manage keeps working.
it.each([
  ["unset", undefined, cancelConfig],
  ["the Manage profile", config.id, config],
  ["unsafe", cancelConfig.id, { ...cancelConfig, features: config.features }],
])("refuses only the cancel flow while the cancel profile is %s", async (_, id, row) => {
  const { stripe, open, settings } = fixture();
  vi.stubEnv("SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION", id);
  settings.mockImplementation(async (asked: string) =>
    asked === config.id && id !== config.id ? config : row,
  );
  await expect(
    membershipPortal(stripe, customer.id, plan.id, "account", "cancel"),
  ).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  settings.mockImplementation(async () => config);
  expect(await membershipPortal(stripe, customer.id, plan.id, "account")).toBe(portalSession.url);
  expect(open).toHaveBeenCalledWith({
    customer: customer.id,
    configuration: config.id,
    return_url: returnUrl,
  });
});
it("never asks Stripe for a session without a pinned configuration", async () => {
  const { stripe, open } = fixture();
  const input = { customerId: customer.id, subscriptionId: plan.id, flow: "cancel" as const };
  const refused = await Promise.all(
    ["", "default", "bpc_"].map((configuration) =>
      openPortalSession(stripe, input, configuration, returnUrl),
    ),
  );
  expect(refused).toEqual([null, null, null]);
  expect(open).not.toHaveBeenCalled();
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

it.each([undefined, "cancel" as const])(
  "accepts an unknown portal feature only when it is off (flow %s)",
  async (flow) => {
    const { stripe, settings } = fixture();
    const base = flow === "cancel" ? cancelConfig : config;
    settings.mockResolvedValueOnce({
      ...base,
      features: { ...base.features, subscription_pause: { enabled: false } },
    });
    await expect(membershipPortalConfiguration(stripe, flow)).resolves.toMatchObject({
      configuration: base.id,
    });
    settings.mockResolvedValueOnce({
      ...base,
      features: { ...base.features, subscription_pause: { enabled: true } },
    });
    await expect(membershipPortalConfiguration(stripe, flow)).rejects.toThrow("Unsafe");
  },
);

// The live Manage and cancel profiles (Lockjaw's read) carry two features
// outside the known five, both off; Stripe always returns subscription_pause
// with a duration. Both must still read back. This fails if the schema is
// tightened to strict or a deep-equal, which would be an outage.
const liveExtras = {
  browser_binding: { enabled: false },
  subscription_pause: { enabled: false, duration: { interval: "month", interval_count: 1 } },
};
it("opens Manage and Cancel on profiles with the live extra features off", async () => {
  const { stripe, settings, open } = fixture();
  settings.mockImplementation(async (asked: string) => {
    const row = asked === cancelConfig.id ? cancelConfig : config;
    return { ...row, features: { ...row.features, ...liveExtras } };
  });
  open.mockResolvedValueOnce(portalSession).mockResolvedValueOnce(cancelSession);
  expect(await membershipPortal(stripe, customer.id, plan.id, "account")).toBe(portalSession.url);
  expect(await membershipPortal(stripe, customer.id, plan.id, "account", "cancel")).toBe(
    portalSession.url,
  );
});

// Lapsed Rails payers (returning-rails-payer-path-20261221): only canceled
// with ended_at, on a customer that owes nothing, reads as "ended".
const endedPlan = {
  ...plan,
  id: "sub_rails",
  customer: "old",
  status: "canceled",
  ended_at: 1_700_000_000,
  metadata: {},
};
function lapsed() {
  const api = fixture();
  api.subscriptions.mockResolvedValue({ data: [endedPlan], has_more: false });
  api.read.mockResolvedValue({ id: "old", balance: 0 });
  return api;
}
it("reads only an ended, settled Egghead plan as ended", async () => {
  const api = lapsed();
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("ended");
  for (const status of ["open", "uncollectible", "draft"])
    expect(api.invoices).toHaveBeenCalledWith({ customer: "old", status, limit: 1 });
  expect(api.subscriptions).toHaveBeenCalledWith({ customer: "old", status: "all", limit: 100 });
  expect(api.read).toHaveBeenCalledWith("old");
  // A credit balance is the customer's money, not a debt.
  api.read.mockResolvedValue({ id: "old", balance: -500 });
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("ended");
  // Fulfilment: the paid purchase on the CB customer plus an ended Rails plan.
  api.list.mockResolvedValue({ data: [{ id: "old" }], has_more: false });
  api.subscriptions.mockImplementation(async ({ customer: id }: { customer: string }) => ({
    data: id === customer.id ? [plan] : [endedPlan],
    has_more: false,
  }));
  expect(await billingOverlap(api.stripe, "buyer@example.test", customer.id, plan.id)).toBe(
    "ended",
  );
});
it("strictBilling tells an earlier plan that is over from one that isn't", async () => {
  const api = lapsed();
  expect(await strictBilling(api.stripe, "buyer@example.test")).toBe("ended");
  api.subscriptions.mockResolvedValue({
    data: [endedPlan, { ...endedPlan, id: "sub_live", status: "active", ended_at: null }],
    has_more: false,
  });
  expect(await strictBilling(api.stripe, "buyer@example.test")).toBe("overlap");
  api.subscriptions.mockResolvedValue({ data: [], has_more: false });
  expect(await strictBilling(api.stripe, "buyer@example.test")).toBe("none");
  expect(api.invoices).not.toHaveBeenCalled();
});
it("hasOverlappingBilling stays strict: an ended plan conflicts, with no invoice read", async () => {
  const api = lapsed();
  expect(await hasOverlappingBilling(api.stripe, "buyer@example.test")).toBe(true);
  api.list.mockResolvedValue({ data: [{ id: "old" }], has_more: false });
  api.subscriptions.mockImplementation(async ({ customer: id }: { customer: string }) => ({
    data: id === customer.id ? [plan] : [endedPlan],
    has_more: false,
  }));
  expect(await hasOverlappingBilling(api.stripe, "buyer@example.test", customer.id, plan.id)).toBe(
    true,
  );
  expect(api.invoices).not.toHaveBeenCalled();
  expect(api.read).not.toHaveBeenCalled();
  // Only no egghead history at all clears it.
  api.subscriptions.mockImplementation(async ({ customer: id }: { customer: string }) => ({
    data: id === customer.id ? [plan] : [],
    has_more: false,
  }));
  expect(await hasOverlappingBilling(api.stripe, "buyer@example.test", customer.id, plan.id)).toBe(
    false,
  );
});
it.each([
  ["no egghead history", [], "none"],
  [
    "an ended plan from another site",
    [
      {
        ...endedPlan,
        items: { data: [{ price: { product: "prod_other", id: "p" } }], has_more: false },
      },
    ],
    "none",
  ],
  ["canceled with ended_at null", [{ ...endedPlan, ended_at: null }], "overlap"],
  [
    "canceled with no ended_at field",
    [{ ...plan, customer: "old", status: "canceled", metadata: {} }],
    "overlap",
  ],
  ["unpaid with ended_at set", [{ ...endedPlan, status: "unpaid" }], "overlap"],
  ["active with ended_at set", [{ ...endedPlan, status: "active" }], "overlap"],
  [
    "active set to cancel at period end",
    [{ ...endedPlan, status: "active", ended_at: null, cancel_at_period_end: true }],
    "overlap",
  ],
  [
    "ended plus a live plan",
    [endedPlan, { ...endedPlan, id: "sub_live", status: "active", ended_at: null }],
    "overlap",
  ],
  [
    "ended plus a past_due plan",
    [endedPlan, { ...endedPlan, id: "sub_due", status: "past_due", ended_at: null }],
    "overlap",
  ],
  ["ended with no items", [{ ...endedPlan, items: { data: [], has_more: false } }], "overlap"],
  [
    "ended with more items",
    [{ ...endedPlan, items: { ...endedPlan.items, has_more: true } }],
    "overlap",
  ],
  // Mixed histories: an expired attempt is skipped only when it can be read.
  [
    "ended plus an expired attempt",
    [endedPlan, { ...endedPlan, id: "sub_try", status: "incomplete_expired", ended_at: null }],
    "ended",
  ],
  [
    "ended plus an expired attempt with more items",
    [
      endedPlan,
      {
        ...endedPlan,
        id: "sub_try",
        status: "incomplete_expired",
        ended_at: null,
        items: { ...endedPlan.items, has_more: true },
      },
    ],
    "overlap",
  ],
  [
    "an expired attempt with no items",
    [
      {
        ...endedPlan,
        status: "incomplete_expired",
        ended_at: null,
        items: { data: [], has_more: false },
      },
    ],
    "overlap",
  ],
] as const)("%s reads as %s", async (_name, data, expected) => {
  const api = lapsed();
  api.subscriptions.mockResolvedValue({ data, has_more: false });
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe(expected);
});
it("an ended plan on the buyer's own CB customer is still a conflict", async () => {
  const api = lapsed();
  api.list.mockResolvedValue({ data: [], has_more: false });
  api.subscriptions.mockResolvedValue({
    data: [{ ...endedPlan, customer: customer.id }],
    has_more: false,
  });
  expect(await billingOverlap(api.stripe, "buyer@example.test", customer.id)).toBe("overlap");
  expect(api.invoices).not.toHaveBeenCalled();
});

// Buying again after a plan bought here has ended (CHECKOUT.md). Only a caller that
// names the buyer gets this answer; every other one still reads a conflict.
const intentId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const otherIntent = "7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
const guestStamp = hostedSignupCheckout({
  signupIntentId: intentId,
  productId: "egghead-pro",
  priceId: "egghead-pro-annual",
  country: "US",
  stripePriceId: "price_annual",
  customerId: customer.id,
  origin: MEMBERSHIP_ORIGIN,
}).metadata;
const ownStamp = {
  ...details,
  organizationId: "org",
  bulk: "false",
  priceId: "egghead-pro-annual",
};
const signedIn = { userId: "account" };
const signedOut = { userId: "account", signupIntentId: intentId };
const ownEnded = { ...endedPlan, id: "sub_first", customer: customer.id, metadata: ownStamp };
/** One person's own ended plan, and maybe one from the old site. */
function returning(own: object[] = [ownEnded], old: object[] = []) {
  const api = fixture();
  const charges = vi.fn().mockResolvedValue({ data: [{ disputed: false }], has_more: false });
  Object.assign(api.stripe.charges, { list: charges });
  api.list.mockResolvedValue({ data: old.length > 0 ? [{ id: "old" }] : [], has_more: false });
  // As Stripe does, ended plans are left out unless all are asked for.
  api.subscriptions.mockImplementation(async (query: { customer: string; status?: string }) => ({
    data: query.status === "all" ? (query.customer === customer.id ? own : old) : [],
    has_more: false,
  }));
  api.read.mockImplementation(async (id: string) => ({ id, balance: 0 }));
  const read = (owner?: { userId: string; signupIntentId?: string }, paid?: string) =>
    billingOverlap(api.stripe, "buyer@example.test", customer.id, paid, undefined, owner);
  return { ...api, charges, read, records: api.read };
}
it.each([
  ["a signed-in purchase", ownStamp, signedIn],
  [
    "a team they set up themselves",
    { ...ownStamp, bulk: "true", egghead_team: "team-volume-v1" },
    signedIn,
  ],
  ["a signed-out purchase", guestStamp, signedOut],
])("their own ended plan from %s is no other billing", async (_name, metadata, owner) => {
  const api = returning([{ ...ownEnded, metadata }]);
  expect(await api.read(owner)).toBe("none");
  expect(api.charges).toHaveBeenCalledWith({ customer: customer.id, limit: 100 });
  expect(api.invoices).toHaveBeenCalledTimes(3);
  // Without the buyer's name it stays the conflict it was, and no charge is read.
  api.charges.mockClear();
  expect(await api.read()).toBe("overlap");
  expect(api.charges).not.toHaveBeenCalled();
  // Delivery: the paid second plan beside the ended first one.
  const second = { ...plan, id: "sub_second" };
  const paid = returning([second, { ...ownEnded, metadata }]);
  expect(await paid.read(owner, second.id)).toBe("none");
  expect(await paid.read(owner)).toBe("overlap");
});
it.each([
  ["no end date from Stripe", { ended_at: null }, signedIn, "overlap"],
  ["a plan still running", { status: "active", ended_at: null }, signedIn, "overlap"],
  ["a plan that failed to renew", { status: "past_due", ended_at: null }, signedIn, "overlap"],
  ["another person's plan", { metadata: { ...ownStamp, userId: "other" } }, signedIn, "unmatched"],
  ["a plan with no stamp", { metadata: {} }, signedIn, "unmatched"],
  ["a signed-out plan nobody vouched for", { metadata: guestStamp }, signedIn, "unmatched"],
  [
    "another signed-out purchase's plan",
    { metadata: guestStamp },
    { ...signedOut, signupIntentId: otherIntent },
    "unmatched",
  ],
])("%s on their customer is still a conflict", async (_name, patch, owner, answer) => {
  const other = { ...ownEnded, id: "sub_other", ...patch };
  const second = { ...plan, id: "sub_second" };
  const lists = [
    // Alone, and on either side of one that is fine.
    { plans: [other] },
    { plans: [ownEnded, other] },
    { plans: [other, ownEnded] },
    // At delivery, beside the plan they just paid for.
    { plans: [second, other], paid: second.id },
    { plans: [second, other, ownEnded], paid: second.id },
  ];
  await mapInOrder(lists, async ({ plans, paid }) => {
    const api = returning(plans);
    expect(await api.read(owner, paid)).toBe(answer);
    expect(api.charges).not.toHaveBeenCalled();
    expect(api.invoices).not.toHaveBeenCalled();
    // A team sells beside neither, and its log says the same for both.
    expect(
      await strictBilling(api.stripe, "buyer@example.test", customer.id, paid, undefined, owner),
    ).toBe("overlap");
  });
});
it("a plan that can still bill counts before an ended one that isn't theirs", async () => {
  const strangers = { ...ownEnded, id: "sub_other", metadata: {} };
  const runs = { ...ownEnded, id: "sub_runs", status: "active", ended_at: null };
  const oldSite = { ...endedPlan, id: "sub_old", status: "active", ended_at: null };
  const second = { ...plan, id: "sub_second" };
  const read = ([own, old, paid]: [object[], object[], string?]) =>
    returning(own, old).read(signedIn, paid);
  const lists: [object[], object[], string?][] = [
    [[strangers, runs], []],
    [[runs, strangers], []],
    [[strangers], [oldSite]],
    [[second, strangers, runs], [], second.id],
  ];
  expect(await Promise.all(lists.map(read))).toEqual(lists.map(() => "overlap"));
  // Held at once, not read again until the payment shows up in Stripe's list
  // ("holds the second plan at once …" in team-checkout.mysql.test.ts).
  expect(await read([[strangers], [], second.id])).toBe("unmatched");
  expect(await read([[strangers], [{ ...endedPlan, id: "sub_old" }]])).toBe("unmatched");
});
it("two ended plans of their own are no other billing either, unless the list is cut short", async () => {
  const both = [ownEnded, { ...ownEnded, id: "sub_second", metadata: guestStamp }];
  const api = returning(both);
  expect(await api.read(signedOut)).toBe("none");
  api.subscriptions.mockResolvedValue({ data: both, has_more: true });
  expect(await api.read(signedOut)).toBe("overlap");
});
it.each([
  ["before a sale", [ownEnded], undefined],
  ["at delivery", [{ ...plan, id: "sub_second" }, ownEnded], "sub_second"],
])("%s, their own ended plan counts while money is owed or was disputed", async (...row) => {
  const [, plans, paid] = row;
  const api = returning(plans);
  api.invoices.mockResolvedValueOnce({ data: [{ id: "in_open" }], has_more: false });
  expect(await api.read(signedIn, paid)).toBe("owes");
  expect(api.charges).not.toHaveBeenCalled();
  const pages = [
    { data: [{ disputed: false }, { disputed: true }], has_more: false },
    { data: [{}], has_more: false },
    // More charges than one page: a person looks.
    { data: [{ disputed: false }], has_more: true },
  ];
  const answers = pages.map((page) => {
    const disputed = returning(plans);
    disputed.charges.mockResolvedValue(page);
    return disputed.read(signedIn, paid);
  });
  expect(await Promise.all(answers)).toEqual(pages.map(() => "disputed"));
});
/** Every line on the console, by level, with nothing printed. */
function consoleLines() {
  const lines = { error: vi.spyOn(console, "error"), warn: vi.spyOn(console, "warn") };
  for (const line of Object.values(lines)) {
    line.mockImplementation(() => {}).mockClear();
    onTestFinished(() => line.mockRestore());
  }
  return lines;
}
// The customer's own record holds the balance, so it belongs to what they owe.
const unreadable = [
  ["subscriptions", "plans"],
  ["charges", "charges"],
  ["invoices", "invoices"],
  ["records", "invoices"],
] as const;
it.each(unreadable)(
  "failing %s are an error of their own, never an answer",
  async (failing, unread) => {
    consoleLines();
    const second = { ...plan, id: "sub_second" };
    const api = returning([second, ownEnded]);
    const cause = Object.assign(new Error("private detail"), { statusCode: 403 });
    api[failing].mockRejectedValueOnce(cause);
    const failed = await api.read(signedIn, second.id).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(EndedPlanUnreadError);
    expect(failed).toMatchObject({
      message: "A customer's billing records could not be read",
      unread,
      cause,
    });
    // Once Stripe answers, so does the read.
    expect(await api.read(signedIn, second.id)).toBe("none");
  },
);
it.each(
  unreadable.flatMap(([failing, unread]) =>
    (
      [
        ["StripePermissionError", "error", "alert"],
        ["StripeAuthenticationError", "error", "alert"],
        ["StripeConnectionError", "warn", "warning"],
        ["StripeRateLimitError", "warn", "warning"],
      ] as const
    ).map(([type, method, kind]) => ({ failing, unread, type, method, kind })),
  ),
)("$failing that fail with $type log one $kind", async (row) => {
  const { failing, unread, type, method, kind } = row;
  const lines = consoleLines();
  const api = returning();
  api[failing].mockRejectedValue(Object.assign(new Error("private detail"), { type }));
  await expect(api.read(signedIn)).rejects.toThrow(EndedPlanUnreadError);
  expect(lines[method].mock.calls).toEqual([
    [
      `[egghead-subscriptions] ${kind}=${unread}-unreadable {"name":"Error","type":"${type}","code":null}`,
    ],
  ]);
  expect(lines[method === "error" ? "warn" : "error"]).not.toHaveBeenCalled();
});
it.each(unreadable)(
  "a customer Stripe doesn't have, found out by its %s, is no outage",
  async (failing, unread) => {
    const lines = consoleLines();
    const api = returning();
    const gone = Object.assign(new Error("No such customer: private detail"), {
      type: "StripeInvalidRequestError",
      code: "resource_missing",
    });
    api[failing].mockRejectedValue(gone);
    const failed = await api.read(signedIn).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(MissingCustomerError);
    expect(failed).not.toHaveProperty("cause");
    expect(lines.error.mock.calls).toEqual([
      [`[egghead-subscriptions] alert=plan-customer-missing {"read":"${unread}"}`],
    ]);
    expect(lines.warn).not.toHaveBeenCalled();
  },
);
it("an old-site plan beside their own ended one is still routed", async () => {
  const api = returning([ownEnded], [endedPlan]);
  expect(await api.read(signedIn)).toBe("ended");
  // Only their own customer's charges are asked for, as today.
  expect(api.charges).toHaveBeenCalledOnce();
  expect(api.charges).toHaveBeenCalledWith({ customer: customer.id, limit: 100 });
  // What the old customer owes counts too.
  api.records.mockImplementation(async (id: string) => ({ id, balance: id === "old" ? 100 : 0 }));
  expect(await api.read(signedIn)).toBe("owes");
  // One of theirs on another customer is no exception: routing is asked about it.
  const elsewhere = returning([ownEnded], [{ ...ownEnded, id: "sub_old", customer: "old" }]);
  expect(await elsewhere.read(signedIn)).toBe("ended");
  const oldOnly = returning([], [endedPlan]);
  expect(await oldOnly.read(signedIn)).toBe("ended");
  expect(oldOnly.charges).not.toHaveBeenCalled();
  const live = returning([ownEnded], [{ ...endedPlan, status: "active", ended_at: null }]);
  expect(await live.read(signedIn)).toBe("overlap");
});
it("opens Manage for a second plan on a signed-out purchase's customer, by our own rows", async () => {
  const api = fixture();
  const record = { ...customer, metadata: signupGuestCustomerMetadata(intentId) };
  const first = { ...endedPlan, id: "sub_first", customer: customer.id, metadata: guestStamp };
  api.read.mockResolvedValue(record);
  api.subscriptions.mockResolvedValue({ data: [plan, first], has_more: false });
  const open = (ours: boolean) =>
    membershipPortal(api.stripe, customer.id, plan.id, "account", undefined, async () => ours);
  expect(await open(true)).toBe(portalSession.url);
  expect(await open(false)).toBeNull();
  // Looser than a sale on purpose: a canceled plan without its end date never hides the bill.
  api.subscriptions.mockResolvedValueOnce({
    data: [plan, { ...first, ended_at: null }],
    has_more: false,
  });
  expect(await open(true)).toBe(portalSession.url);
  // A caller that brings no proof gets no page.
  expect(await membershipPortal(api.stripe, customer.id, plan.id, "account")).toBeNull();
  const beside = [
    { ...first, status: "active" },
    { ...first, metadata: { ...guestStamp, signup_intent_id: otherIntent } },
    { ...first, metadata: {} },
  ];
  await mapInOrder(beside, async (other) => {
    api.subscriptions.mockResolvedValueOnce({ data: [plan, other], has_more: false });
    expect(await open(true)).toBeNull();
  });
  // A signed-out plan has its own page: this one never manages it.
  await mapInOrder(["active", "canceled"], async (status) => {
    api.subscriptions.mockResolvedValueOnce({
      data: [{ ...plan, status, metadata: guestStamp }],
      has_more: false,
    });
    expect(await open(true)).toBeNull();
  });
  // Builder is told which intent the customer carries, and only then.
  writer.production = true;
  writer.portal.mockResolvedValue("https://billing.stripe.com/p/session/builder");
  try {
    await open(true);
    expect(writer.portal).toHaveBeenCalledWith({
      action: "portal",
      customerId: customer.id,
      subscriptionId: plan.id,
      userId: "account",
      signupIntentId: intentId,
    });
    api.read.mockResolvedValue(customer);
    api.subscriptions.mockResolvedValue({ data: [plan], has_more: false });
    // The customer names the user, so our rows aren't asked.
    await open(false);
    expect(writer.portal).toHaveBeenLastCalledWith({
      action: "portal",
      customerId: customer.id,
      subscriptionId: plan.id,
      userId: "account",
    });
  } finally {
    writer.production = false;
  }
});
it.each([
  ["an open invoice", "open", { data: [{ id: "in_open" }], has_more: false }],
  ["an uncollectible invoice", "uncollectible", { data: [{ id: "in_bad" }], has_more: false }],
  ["an open invoice page cut short", "open", { data: [], has_more: true }],
  ["an uncollectible page cut short", "uncollectible", { data: [], has_more: true }],
  // A draft finalises on its own and can still charge after the cancel.
  ["a draft invoice", "draft", { data: [{ id: "in_draft" }], has_more: false }],
  ["a draft page cut short", "draft", { data: [], has_more: true }],
] as const)("%s on the old customer refuses", async (_name, status, page) => {
  const api = lapsed();
  api.invoices.mockImplementation(async (query: { status: string }) =>
    query.status === status ? page : { data: [], has_more: false },
  );
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("owes");
});
it.each([
  ["a debit balance", { id: "old", balance: 1 }],
  ["a deleted customer", { id: "old", deleted: true, balance: 0 }],
  ["a customer with no readable balance", { id: "old" }],
])("%s on the old customer refuses", async (_name, record) => {
  const api = lapsed();
  api.read.mockResolvedValue(record);
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("owes");
});
it("a failed invoice or customer read is never a clearance", async () => {
  consoleLines();
  const invoice = lapsed();
  invoice.invoices.mockRejectedValueOnce(Error("outage"));
  await expect(billingOverlap(invoice.stripe, "buyer@example.test")).rejects.toThrow(
    EndedPlanUnreadError,
  );
  const record = lapsed();
  record.read.mockRejectedValueOnce(Error("outage"));
  await expect(billingOverlap(record.stripe, "buyer@example.test")).rejects.toThrow(
    EndedPlanUnreadError,
  );
});

it("one owing customer among several ended ones refuses", async () => {
  const api = lapsed();
  api.list.mockResolvedValue({ data: [{ id: "old" }, { id: "older" }], has_more: false });
  api.subscriptions.mockImplementation(async ({ customer: id }: { customer: string }) => ({
    data: [{ ...endedPlan, id: "sub_" + id, customer: id }],
    has_more: false,
  }));
  api.read.mockImplementation(async (id: string) => ({ id, balance: id === "older" ? 100 : 0 }));
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("owes");
  api.read.mockImplementation(async (id: string) => ({ id, balance: 0 }));
  expect(await billingOverlap(api.stripe, "buyer@example.test")).toBe("ended");
});
