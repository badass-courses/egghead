import assert from "node:assert/strict";
import { inspect } from "node:util";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { beforeEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  accounts: vi.fn<() => Promise<{ id: string }[]>>(),
  imported: vi.fn<(userId: string) => Promise<boolean>>(),
  paysOld: vi.fn<(userId: string) => Promise<boolean>>(),
  services: vi.fn<() => unknown>(),
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: f.accounts }) }) }),
  }),
}));
vi.mock("../../src/subscriptions/status", () => ({ hasImportedSubscriptionAccess: f.imported }));
vi.mock("../../src/subscriptions/imported-billing", () => ({ paysOnOldSite: f.paysOld }));
vi.mock("../../src/subscriptions/catalog", () => ({ getMembershipServices: f.services }));
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import { hasRunningOldPlan, oldPlanAtStripe } from "../../src/signup/old-plan";
import { EndedPlanUnreadError } from "../../src/subscriptions/pilot";

const emailNormalized = "member@example.invalid";
const person = { emailNormalized, railsUserId: parseRailsUserId(7_700_105) };
type Plan = {
  status: string;
  ended_at: number | null;
  metadata: Record<string, string>;
  items: { has_more: boolean; data: unknown[] };
};
const items = {
  has_more: false,
  data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_old" } }],
};
const running: Plan = { status: "active", ended_at: null, metadata: {}, items };
const ended: Plan = { ...running, status: "canceled", ended_at: 1_700_000_000 };
const elsewhere = { has_more: false, data: [{ price: { product: "prod_other", id: "price_o" } }] };
/** The metadata of a plan sold here, signed in or signed out. */
const soldHere = { site: "egghead.io", egghead_owner: "cb", egghead_checkout: "membership-v1" };

function stripeWith(
  plans: readonly Plan[],
  options: { customers?: number; more?: boolean; onlySearchFinds?: boolean } = {},
) {
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const customers = Array.from({ length: options.customers ?? 1 }, (_, n) => ({ id: `cus_${n}` }));
  Object.assign(stripe.customers, {
    list: async () => ({ data: options.onlySearchFinds ? [] : customers, has_more: false }),
    search: async () => ({ data: options.onlySearchFinds ? customers : [], has_more: false }),
  });
  Object.assign(stripe.subscriptions, {
    list: async ({ customer }: { customer: string }) => ({
      data: customer === "cus_0" ? plans : [],
      has_more: options.more ?? false,
    }),
  });
  return stripe;
}
const serve = (stripe: StripePaymentAdapter["stripe"]) =>
  f.services.mockReturnValue({ payments: { stripe } });

beforeEach(() => {
  vi.resetAllMocks();
  f.accounts.mockResolvedValue([]);
  f.imported.mockResolvedValue(false);
  f.paysOld.mockResolvedValue(false);
  serve(stripeWith([]));
});

it.each<[string, Plan[], boolean]>([
  ["nothing", [], false],
  ["an ended plan", [ended], false],
  ["a running plan", [running], true],
  ["one that ends later", [{ ...running, status: "active" }, ended], true],
  ["an unpaid plan", [{ ...running, status: "past_due" }], true],
  ["a plan canceled without an end", [{ ...ended, ended_at: null }], true],
  ["a plan known only by its site", [{ ...running, metadata: { site: "egghead" } }], true],
  ["a plan with items left out", [{ ...running, items: { ...items, has_more: true } }], true],
  ["a plan without items", [{ ...running, items: { has_more: false, data: [] } }], true],
  // Over is over, whoever sold it.
  ["an ended plan without items", [{ ...ended, items: { has_more: false, data: [] } }], false],
  ["an ended plan with items left out", [{ ...ended, items: { ...items, has_more: true } }], false],
  ["an expired attempt", [{ ...running, status: "incomplete_expired" }], false],
  ["another product", [{ ...running, items: elsewhere }], false],
  // The plan a buyer has just paid for, before anything here knows of it.
  ["a plan sold here", [{ ...running, metadata: soldHere }], false],
  ["a plan with our owner mark only", [{ ...running, metadata: { egghead_owner: "cb" } }], false],
  [
    "a plan with everything but that mark",
    [{ ...running, metadata: { ...soldHere, egghead_owner: "rails" } }],
    true,
  ],
  ["one sold here beside an old one", [{ ...running, metadata: soldHere }, running], true],
])("Stripe under the address: %s", async (_name, plans, old) => {
  expect(await oldPlanAtStripe(stripeWith(plans), emailNormalized)).toBe(old);
});

it("more than it reads counts as a running plan, never as none", async () => {
  expect(await oldPlanAtStripe(stripeWith([], { customers: 10 }), emailNormalized)).toBe(false);
  expect(await oldPlanAtStripe(stripeWith([], { customers: 11 }), emailNormalized)).toBe(true);
  expect(await oldPlanAtStripe(stripeWith([ended], { more: true }), emailNormalized)).toBe(true);
});

it("a customer that only Stripe's search finds counts, and a failed search is never a no", async () => {
  // Their address is stored there as Member@Example.invalid, which the list doesn't match.
  const stripe = stripeWith([running], { onlySearchFinds: true });
  expect(await oldPlanAtStripe(stripe, emailNormalized)).toBe(true);
  Object.assign(stripe.customers, { search: () => Promise.reject(new Error("synthetic")) });
  serve(stripe);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(hasRunningOldPlan(person)).rejects.toThrow(EndedPlanUnreadError);
});

it("a plan that Stripe doesn't have is no reason to try again: a person has to look", async () => {
  const alert = vi.spyOn(console, "error").mockImplementation(() => {});
  f.accounts.mockResolvedValue([{ id: "user-1" }]);
  f.paysOld.mockRejectedValueOnce(
    Object.assign(new Error("No such subscription: 'sub_gone'"), { code: "resource_missing" }),
  );
  expect(await hasRunningOldPlan(person)).toBe(true);
  expect(alert.mock.calls).toEqual([["[egghead-subscriptions] alert=old-plan-missing {}"]]);
});

it("any one of the three says yes, and only all three together say no", async () => {
  // Nobody here has this Rails id: only Stripe can say.
  expect(await hasRunningOldPlan(person)).toBe(false);
  expect(f.imported).not.toHaveBeenCalled();
  serve(stripeWith([running]));
  expect(await hasRunningOldPlan(person)).toBe(true);

  serve(stripeWith([]));
  f.accounts.mockResolvedValue([{ id: "user-1" }]);
  expect(await hasRunningOldPlan(person)).toBe(false);
  expect(f.imported).toHaveBeenLastCalledWith("user-1");
  expect(f.paysOld).toHaveBeenLastCalledWith("user-1");
  // A teammate: access from the import, and nothing of their own at Stripe.
  f.imported.mockResolvedValueOnce(true);
  expect(await hasRunningOldPlan(person)).toBe(true);
  // The plan's customer has another address than the account.
  f.paysOld.mockResolvedValueOnce(true);
  expect(await hasRunningOldPlan(person)).toBe(true);
});

it("a read that fails is never a no, whichever it is, and says neither the address nor the Rails id", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  f.accounts.mockResolvedValue([{ id: "user-1" }]);
  const down = Object.assign(new Error(`lost ${emailNormalized} 7700105`), { sql: "7700105" });
  /** What it throws can end up in a log whole, cause included. */
  const unread = async () => {
    const error: unknown = await hasRunningOldPlan(person).catch((thrown: unknown) => thrown);
    assert.ok(error instanceof EndedPlanUnreadError);
    const whole = inspect(error, { depth: 10 });
    for (const secret of ["example.invalid", "7700105"]) expect(whole).not.toContain(secret);
  };
  const broken = stripeWith([]);
  Object.assign(broken.subscriptions, { list: () => Promise.reject(down) });
  serve(broken);
  // Someone is there to be read, so the plan list is asked for.
  await unread();
  serve(stripeWith([]));
  f.accounts.mockRejectedValueOnce(down);
  await unread();
  f.imported.mockRejectedValueOnce(down);
  await unread();
  f.paysOld.mockRejectedValueOnce(down);
  await unread();
  // Payments aren't set up here, so nothing could be asked. That one is an alert.
  const alert = vi.spyOn(console, "error").mockImplementation(() => {});
  f.services.mockReturnValue(null);
  await unread();
  expect(alert.mock.calls.concat(log.mock.calls)).toHaveLength(5);
  expect(JSON.stringify([alert.mock.calls, log.mock.calls])).not.toMatch(
    /example\.invalid|7700105/,
  );
});
