import { inspect } from "node:util";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMemberBilling, getMembershipBillingPortalUrl } from "../../src/subscriptions/billing";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import { paysOnOldSite } from "../../src/subscriptions/imported-billing";
import type { ImportedPortal, ReadStripe } from "../../src/subscriptions/imported-portal";

// Billing for a plan bought on the old site: which plan the profile shows, and
// what the buttons ask builder for. Who owns the plan is proven on real MySQL
// (scripts/old-site-billing.mysql.test.ts).
const api = vi.hoisted(() => ({
  provider: vi.fn(),
  builder: vi.fn(),
  native: vi.fn(),
  regular: vi.fn(),
  lookup: vi.fn(),
  pays: vi.fn(),
  pool: { execute: vi.fn() },
}));
vi.mock("../../src/subscriptions/status", () => ({ getBillingSubscriptionForUser: api.native }));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    query: {
      merchantSubscription: {
        findFirst: async () => ({ identifier: "sub_new", merchantCustomerId: "buyer" }),
      },
      merchantCustomer: { findFirst: async () => ({ identifier: "cus_new" }) },
    },
  }),
}));
vi.mock("../../src/db/local-docker", () => ({ getEggheadMysqlPool: () => api.pool }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: api.provider,
  getSiteUrl: () => "https://egghead-web.vercel.app",
}));
vi.mock("../../src/subscriptions/pilot", () => ({ membershipPortal: api.regular }));
vi.mock("../../src/subscriptions/builder-payments", () => ({ builderPortal: api.builder }));
vi.mock("../../src/subscriptions/imported-portal", () => ({
  importedPortal: api.lookup,
  paysForImportedPlan: api.pays,
}));

const RENEWS = 1_900_000_000;
type Plan = {
  status?: string;
  cancel_at_period_end?: boolean;
  quantity?: number;
  /** Stripe gives no date. */
  undated?: boolean;
  /** How reading it fails. */
  unread?: Error;
  /** What our own row says about a plan from here. */
  stored?: { status?: string; fields?: object };
};
function stripePlan(id: string, change: Plan = {}) {
  return {
    id,
    customer: id === "sub_new" ? "cus_new" : "cus_old",
    status: change.status ?? "active",
    cancel_at_period_end: change.cancel_at_period_end ?? false,
    current_period_end: change.undated ? null : RENEWS,
    latest_invoice: null,
    metadata: {},
    items: {
      data: [
        {
          quantity: change.quantity ?? 1,
          price: {
            id: "price_list",
            currency: "usd",
            unit_amount: 25_000,
            billing_scheme: "per_unit",
            recurring: { interval: "year", interval_count: 1 },
          },
        },
      ],
    },
  };
}

/** The member's plans on Stripe. The lookup reads the old ones through the same
 * reader the site gives it, and opens for whatever is still running. */
function member(plans: { new?: Plan; old?: Record<string, Plan> }) {
  const old = plans.old ?? {};
  const customers = vi.fn(async (id: string) => ({ id }));
  // Credit on the account has paid for part of it.
  const upcoming = vi.fn(async (_: { subscription: string }) => ({
    amount_due: 4_000,
    total: 15_000,
    currency: "usd",
  }));
  const payments = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(payments, {
    getSubscription: async (id: string) => {
      const plan = id === "sub_new" ? plans.new : old[id];
      if (plan?.unread) throw plan.unread;
      return stripePlan(id, plan);
    },
  });
  Object.assign(payments.stripe.customers, { retrieve: customers });
  Object.assign(payments.stripe.invoices, { retrieveUpcoming: upcoming });
  const listed = vi.fn((_: { customer: string; status: string; limit: number }) => ({
    autoPagingToArray: async () => [
      { id: "sub_old", metadata: {} },
      { id: "sub_ended", metadata: { userId: "someone" } },
    ],
  }));
  Object.assign(payments.stripe.subscriptions, { list: listed });
  api.provider.mockReturnValue({ options: { paymentsAdapter: payments } });
  api.native.mockResolvedValue(
    plans.new
      ? {
          merchantSubscriptionId: "local",
          status: "active",
          fields: { ownerId: "buyer" },
          ...plans.new.stored,
        }
      : null,
  );
  api.lookup.mockImplementation(
    async (_db: unknown, stripe: ReadStripe): Promise<ImportedPortal> => {
      const found = await Promise.all(Object.keys(old).map((id) => stripe.runningPlan(id)));
      const running = found.filter((plan) => plan !== null);
      return running[0]
        ? { state: "open", customerId: running[0].customerId, plans: running }
        : { state: "none" };
    },
  );
  return { customers, upcoming, listed };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
  api.builder.mockResolvedValue("https://billing.stripe.com/p/session/old");
  api.regular.mockResolvedValue("https://billing.stripe.com/p/session/new");
});

describe("what the profile shows", () => {
  it("shows an old-site plan at its next invoice's price, not the list price", async () => {
    const { upcoming } = member({ old: { sub_old: {} } });
    expect(await getMemberBilling("buyer")).toEqual({
      billingInterval: "Yearly",
      cost: "$150.00",
      costIsNextInvoice: true,
      renewsAt: new Date(RENEWS * 1000),
      cancelAtPeriodEnd: false,
      running: true,
      pastDue: false,
      team: false,
    });
    expect(upcoming).toHaveBeenCalledWith({ subscription: "sub_old" });
    expect(api.lookup.mock.calls[0]?.[0]).toBe(api.pool);
    expect(api.lookup.mock.calls[0]?.[2]).toBe("buyer");
  });

  it("says the price isn't known when Stripe has no next invoice, and keeps the date", async () => {
    const { upcoming } = member({ old: { sub_old: {} } });
    upcoming.mockRejectedValue(new Error("invoice_upcoming_none"));
    expect(await getMemberBilling("buyer")).toMatchObject({
      cost: null,
      renewsAt: new Date(RENEWS * 1000),
    });
    const ending = member({ old: { sub_old: { cancel_at_period_end: true } } });
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: null, cancelAtPeriodEnd: true });
    expect(ending.upcoming).not.toHaveBeenCalled();
  });

  it("gives the date of an old team without a seat left", async () => {
    const { upcoming } = member({ old: { sub_old: { quantity: 0 } } });
    upcoming.mockResolvedValue({ amount_due: 0, total: 0, currency: "usd" });
    expect(await getMemberBilling("buyer")).toMatchObject({
      cost: "$0.00",
      renewsAt: new Date(RENEWS * 1000),
      running: true,
      team: false,
    });
    // Without a date from Stripe there is none to show, and the rest stays.
    member({ old: { sub_old: { quantity: 0, undated: true } } });
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: "$150.00", renewsAt: null });
  });

  it("takes a plan Stripe never had for no plan, and any other failure for a failure", async () => {
    // The old site gave a gift an id of its own. Someone can pay as well.
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = { type: "StripeInvalidRequestError", code: "resource_missing" };
    const gift = Object.assign(new Error("No such subscription"), missing, { statusCode: 404 });
    member({ old: { sub_gift_not_in_stripe_1: { unread: gift }, sub_old: {} } });
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: "$150.00", running: true });
    expect(await getMembershipBillingPortalUrl("buyer")).not.toBeNull();
    member({ old: { sub_gift_not_in_stripe_1: { unread: gift } } });
    expect(await getMemberBilling("buyer")).toBeNull();
    expect(log).not.toHaveBeenCalled();
    await mapInOrder(
      [
        Object.assign(new Error("Too many requests"), { code: "rate_limit", statusCode: 429 }),
        Object.assign(new Error("No such route"), { statusCode: 404 }),
        Object.assign(new Error("Odd"), missing, { statusCode: 400 }),
      ],
      async (unread) => {
        member({ old: { sub_gift_not_in_stripe_1: { unread }, sub_old: {} } });
        expect(await getMemberBilling("buyer")).toBe("unavailable");
      },
    );
  });

  it("puts a running new-site plan first, and says when the old site has one too", async () => {
    member({ new: {} });
    const alone = await getMemberBilling("buyer");
    expect(alone).not.toHaveProperty("oldPlan");
    expect(alone).not.toHaveProperty("costIsNextInvoice");
    member({ new: {}, old: { sub_old: {} } });
    expect(await getMemberBilling("buyer")).toMatchObject({
      cost: "$250.00",
      running: true,
      oldPlan: "running",
    });
    // The lookup refuses a member with a plan on each site.
    api.lookup.mockResolvedValue({
      state: "refused",
      reason: "new_site_plan",
      subscriptionId: null,
    });
    expect(await getMemberBilling("buyer")).toMatchObject({ oldPlan: "running" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    api.lookup.mockRejectedValue(new Error("gone"));
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: "$250.00", oldPlan: "unknown" });
    expect(log).toHaveBeenCalledOnce();
  });

  it("doesn't take a team that moved over for a second plan", async () => {
    // Its import record stays, so the lookup is given the same plan again.
    const { customers } = member({ new: {}, old: { sub_new: {} } });
    expect(await getMemberBilling("buyer")).not.toHaveProperty("oldPlan");
    expect(customers).not.toHaveBeenCalled();
  });

  it("puts a running old-site plan before one that ended here", async () => {
    member({ new: { status: "canceled" }, old: { sub_old: { status: "past_due", quantity: 5 } } });
    expect(await getMemberBilling("buyer")).toMatchObject({
      cost: "$150.00",
      running: true,
      pastDue: true,
      team: true,
    });
    member({ new: { status: "canceled" } });
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: "$250.00", running: false });
  });

  it("shows no single price or date for several plans on one customer", async () => {
    const { upcoming } = member({ old: { sub_a: {}, sub_b: {} } });
    expect(await getMemberBilling("buyer")).toEqual({
      billingInterval: null,
      cost: null,
      renewsAt: null,
      cancelAtPeriodEnd: false,
      running: true,
      pastDue: false,
      team: false,
    });
    expect(upcoming).not.toHaveBeenCalled();
    // One set to end already leaves nothing to cancel by hand.
    member({ old: { sub_a: { status: "past_due", cancel_at_period_end: true }, sub_b: {} } });
    expect(await getMemberBilling("buyer")).not.toHaveProperty("supportCancels");
  });

  it("treats an ended old-site plan as no plan, without reading its customer", async () => {
    const { customers } = member({ old: { sub_old: { status: "canceled" } } });
    expect(await getMemberBilling("buyer")).toBeNull();
    expect(customers).not.toHaveBeenCalled();
  });

  it("shows nothing for a plan Support has to handle", async () => {
    member({ old: { sub_old: {} } });
    api.lookup.mockResolvedValue({
      state: "refused",
      reason: "several_customers",
      subscriptionId: null,
    });
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    expect(api.builder).not.toHaveBeenCalled();
    // Nor does it show, or open, a plan that ended here.
    member({ new: { status: "canceled" } });
    api.lookup.mockResolvedValue({
      state: "refused",
      reason: "several_customers",
      subscriptionId: null,
    });
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    expect(api.regular).not.toHaveBeenCalled();
  });

  it("logs a failed read without the member or the message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    member({ old: { sub_old: {} } });
    api.lookup.mockRejectedValue(new Error("buyer@example.invalid"));
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(log).toHaveBeenCalledOnce();
    expect(inspect(log.mock.calls)).not.toMatch(/buyer|example/);
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    // A plan that ended here doesn't stand in for it.
    member({ new: { status: "canceled" } });
    api.lookup.mockRejectedValue(new Error("gone"));
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    expect(api.regular).not.toHaveBeenCalled();
  });

  it("never reads a failure on a new-site plan as no plan", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    member({ new: {} });
    api.native.mockRejectedValue(new Error("gone"));
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    // Our row says it runs, and Stripe can't be asked.
    member({ new: {} });
    api.provider.mockReturnValue(null);
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    // Our row says it ended: that is no plan.
    member({ new: { stored: { status: "canceled" } } });
    api.provider.mockReturnValue(null);
    expect(await getMemberBilling("buyer")).toBeNull();
  });

  it("leaves a team handed back to Rails to Support, on the page and at the click", async () => {
    const handover = {
      state: "released",
      source: "rails_account_subscription",
      sourceId: "17",
      organizationId: "team",
      adoptedAt: 1,
      releasedAt: 2,
      closedGrants: [{ id: "grant", userId: null }],
      clearedMemberships: [],
    };
    const released = { stored: { fields: { ownerId: "buyer", handover } } };
    member({ new: released });
    expect(await getMemberBilling("buyer")).toBe("unavailable");
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    // Once the import has it, both use the import.
    member({ new: released, old: { sub_new: {} } });
    expect(await getMemberBilling("buyer")).toMatchObject({ cost: "$150.00", running: true });
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/old",
    );
    expect(api.regular).not.toHaveBeenCalled();
  });
});

describe("what the buttons ask for", () => {
  it("opens Manage for the old-site plan after looking it up again", async () => {
    member({ old: { sub_old: {} } });
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/old",
    );
    expect(api.lookup).toHaveBeenCalledOnce();
    expect(api.builder).toHaveBeenCalledWith({
      action: "rails-portal",
      userId: "buyer",
      customerId: "cus_old",
      subscriptionId: "sub_old",
    });
  });

  it.each<[string, Record<string, Plan>]>([
    ["both", { sub_a: { status: "past_due" }, sub_b: { status: "past_due" } }],
    ["the first", { sub_a: { status: "past_due" }, sub_b: {} }],
    ["the second", { sub_a: {}, sub_b: { status: "past_due" } }],
  ])("leaves canceling to Support when %s of two plans is past due", async (_, old) => {
    member({ old });
    expect(await getMemberBilling("buyer")).toMatchObject({ pastDue: true, supportCancels: true });
    // Ending one would look like leaving, and the other would still charge them.
    expect(await getMembershipBillingPortalUrl("buyer", "cancel")).toBeNull();
    expect(api.builder).not.toHaveBeenCalled();
    // The card can still be changed.
    await getMembershipBillingPortalUrl("buyer");
    expect(api.builder.mock.calls).toEqual([
      [
        {
          action: "rails-portal",
          userId: "buyer",
          customerId: "cus_old",
          subscriptionId: "sub_a",
        },
      ],
    ]);
  });

  // What Stripe says at the click decides, not what the page showed before it.
  it("offers Cancel as soon as Stripe says a payment failed", async () => {
    member({ old: { sub_old: {} } });
    expect(await getMemberBilling("buyer")).toMatchObject({ pastDue: false });
    member({ old: { sub_old: { status: "past_due" } } });
    expect(await getMemberBilling("buyer")).toMatchObject({ pastDue: true });
    await getMembershipBillingPortalUrl("buyer", "cancel");
    expect(api.builder).toHaveBeenLastCalledWith({
      action: "rails-portal",
      userId: "buyer",
      customerId: "cus_old",
      subscriptionId: "sub_old",
      flow: "cancel",
    });
  });

  it.each<[string, Plan]>([
    ["the payment went through", {}],
    ["a cancel was scheduled", { status: "past_due", cancel_at_period_end: true }],
  ])("a Cancel click opens Manage when %s since the page was shown", async (_, now) => {
    member({ old: { sub_old: { status: "past_due" } } });
    expect(await getMemberBilling("buyer")).toMatchObject({ pastDue: true });
    member({ old: { sub_old: now } });
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBe(
      "https://billing.stripe.com/p/session/old",
    );
    // Without `flow`, which would end a paid-up plan at once.
    expect(api.builder.mock.calls).toEqual([
      [
        {
          action: "rails-portal",
          userId: "buyer",
          customerId: "cus_old",
          subscriptionId: "sub_old",
        },
      ],
    ]);
  });

  it("gives the lookup every plan on the customer, with the member it names", async () => {
    const { listed } = member({ old: { sub_old: {} } });
    await getMembershipBillingPortalUrl("buyer");
    const stripe: ReadStripe | undefined = api.lookup.mock.calls[0]?.[1];
    expect(await stripe?.customerPlans("cus_old")).toEqual([
      { id: "sub_old", userId: null },
      { id: "sub_ended", userId: "someone" },
    ]);
    expect(listed).toHaveBeenCalledWith({ customer: "cus_old", status: "all", limit: 100 });
  });

  it("sends a running new-site plan down its own path", async () => {
    member({ new: {}, old: { sub_old: {} } });
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/new",
    );
    expect(api.lookup).not.toHaveBeenCalled();
    expect(api.builder).not.toHaveBeenCalled();
  });

  it("still opens billing for a plan that ended here when there is no old one", async () => {
    member({ new: { status: "canceled" } });
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/new",
    );
    expect(api.builder).not.toHaveBeenCalled();
  });

  it("looks nothing up without the production writer, which alone can ask builder", async () => {
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "0");
    member({ old: { sub_old: {} } });
    expect(await getMemberBilling("buyer")).toBeNull();
    expect(await getMembershipBillingPortalUrl("buyer")).toBeNull();
    expect(api.lookup).not.toHaveBeenCalled();
  });
});

describe("before checkout sells a plan", () => {
  type Pays = (db: unknown, runningPlan: ReadStripe["runningPlan"], id: string) => Promise<boolean>;
  it("asks the import, with the plans as Stripe has them now", async () => {
    member({ old: { sub_old: { status: "past_due" }, sub_ended: { status: "canceled" } } });
    api.pays.mockImplementation((async (db, runningPlan, id) => {
      expect(db).toBe(api.pool);
      expect(id).toBe("buyer");
      expect(await runningPlan("sub_ended")).toBeNull();
      return (await runningPlan("sub_old")) !== null;
    }) satisfies Pays);
    expect(await paysOnOldSite("buyer")).toBe(true);
  });

  it("sells to someone whose old gift has no Stripe plan behind it", async () => {
    const unread = Object.assign(new Error("No such subscription"), {
      code: "resource_missing",
      statusCode: 404,
    });
    member({ old: { sub_gift_not_in_stripe_1: { unread } } });
    api.pays.mockImplementation(
      (async (_db, runningPlan) =>
        (await runningPlan("sub_gift_not_in_stripe_1")) !== null) satisfies Pays,
    );
    expect(await paysOnOldSite("buyer")).toBe(false);
  });

  it("passes a failed read on, and asks nothing where nothing can be sold", async () => {
    member({});
    api.pays.mockRejectedValue(new Error("gone"));
    await expect(paysOnOldSite("buyer")).rejects.toThrow("gone");
    api.pays.mockClear();
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "0");
    expect(await paysOnOldSite("buyer")).toBe(false);
    expect(api.pays).not.toHaveBeenCalled();
  });
});
