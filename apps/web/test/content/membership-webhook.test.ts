import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { completedSubscriptionCheckout } from "../../../../scripts/subscription-checkout-fixture";
import { SubscriptionDataError } from "../../src/subscriptions/alerts";

const deps = vi.hoisted(() => ({
  provider: vi.fn(),
  load: vi.fn(),
  route: vi.fn(),
  publish: vi.fn(),
  hold: vi.fn(),
  check: vi.fn(),
  record: vi.fn(),
}));
vi.mock("../../src/inngest/client", () => ({ inngest: { send: deps.publish } }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: deps.provider,
}));
vi.mock("../../src/subscriptions/stripe-billing", () => ({
  loadTenantStripeSubscription: deps.load,
}));
vi.mock("../../src/subscriptions/write-policy", () => ({
  membershipDeliveryAllowed: deps.check,
  membershipWritesAllowed: deps.check,
}));
vi.mock("../../src/subscriptions/ownership-seam", () => ({ decideEventOwnership: deps.route }));
vi.mock("../../src/subscriptions/deleted-customers", () => ({
  recordDeletedCustomer: deps.record,
}));
vi.mock("../../src/subscriptions/customer-records", () => ({
  hasEggheadCustomerRecord: async () => true,
}));
vi.mock("../../src/subscriptions/checkout-receipts", () => ({ reportCheckoutFailure: deps.hold }));
import { POST } from "../../src/app/api/stripe/subscriptions/route";
import { handleSubscriptionDeletion } from "../../src/subscriptions/webhook";
import { membershipTopic } from "../../src/subscriptions/membership-events";
import { DISPUTE_WRITES_BLOCKED } from "../../src/subscriptions/dispute-cancel";
import { NEW_SUBSCRIPTION_CREATED_EVENT } from "@coursebuilder/core/events/commerce";

const secret = "whsec_synthetic_only";
const checkout = {
  ...completedSubscriptionCheckout,
  livemode: true,
  data: {
    object: {
      ...completedSubscriptionCheckout.data.object,
      livemode: true,
      metadata: {
        egghead_owner: "cb",
        egghead_checkout: "membership-v1",
        egghead_checkout_id: "17db1a21-a351-4e5e-b19e-bfed82063ef4",
        site: "egghead.io",
        userId: "user",
        email: "omit-me@example.invalid",
      },
      customer_details: { email: "omit-me@example.invalid", address: null, name: "omit-me" },
      success_url: "https://example.test/omit-me",
      custom_fields: [{ value: "omit-me" }],
    },
  },
};
const invoice = {
  id: "evt_invoice",
  created: 123,
  livemode: true,
  type: "invoice.paid",
  data: { object: { id: "in_paid", subscription: "sub_test", customer: "cus_test" } },
};
const update = {
  object: "event",
  id: "evt_updated",
  created: 124,
  livemode: true,
  type: "customer.subscription.updated",
  data: {
    previous_attributes: { email: "omit-me" },
    object: {
      id: "sub_test",
      object: "subscription",
      status: "active",
      customer: "cus_test",
      metadata: { arbitrary: "omit-me" },
      items: { data: [{ id: "si", price: { id: "price", product: "prod" } }] },
    },
  },
};
function signed(event: unknown = checkout, key = secret, seconds = 0) {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000) + seconds;
  const signature = createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex");
  return new Request("https://egghead-web.vercel.app/api/stripe/subscriptions", {
    method: "POST",
    headers: { "stripe-signature": `t=${timestamp},v1=${signature}` },
    body,
  });
}
beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("SUBSCRIPTION_STRIPE_WEBHOOK_SECRET", secret);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_generic");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", undefined);
  deps.check.mockReturnValue(true);
  deps.provider.mockReturnValue({ options: { paymentsAdapter: { stripe: {} } } });
  deps.route.mockResolvedValue({
    stamp: { owner: "cb" },
    eventCreated: 124,
    stripeCustomerId: "cus_test",
  });
  deps.record.mockResolvedValue(1);
  deps.publish.mockResolvedValue({ ids: ["published"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
it("checks raw Stripe signatures, time and mode before doing any work", async () => {
  await Promise.all(
    [
      signed(checkout, "whsec_generic"),
      signed(checkout, "grant-secret"),
      signed(checkout, secret, -301),
      signed(checkout, secret, 400),
      signed({ ...checkout, livemode: false }),
      signed({}),
      new Request("https://example.test", { method: "POST", body: "{}" }),
    ].map(async (req) => expect((await POST(req)).status).toBe(400)),
  );
  vi.stubEnv("SUBSCRIPTION_STRIPE_WEBHOOK_SECRET", undefined);
  expect((await POST(signed())).status).toBe(503);
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  expect((await POST(signed())).status).toBe(404);
  expect(deps.check).not.toHaveBeenCalled();
  expect(deps.provider).not.toHaveBeenCalled();
  expect(deps.publish).not.toHaveBeenCalled();
});
it("safely stages the endpoint, retries native orders and skips existing billing", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
  expect((await POST(signed())).status).toBe(503);
  expect((await POST(signed(invoice))).status).toBe(200);
  expect(
    (
      await POST(
        signed({
          ...update,
          data: {
            object: { ...update.data.object, metadata: { egghead_checkout: "membership-v1" } },
          },
        }),
      )
    ).status,
  ).toBe(503);
  expect(deps.provider).not.toHaveBeenCalled();
  expect(deps.publish).not.toHaveBeenCalled();
});
it("raises an alarm for a receipt nobody sends while the writer is off", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const paid = { ...invoice, type: "invoice.payment_succeeded" };
  const post = async (event: unknown) => expect((await POST(signed(event))).status).toBe(200);
  await post(paid);
  // Created at 123: one second before our moment, then in it.
  vi.stubEnv("EGGHEAD_RECEIPT_OLD_PLANS_FROM", "1970-01-01T00:02:04Z");
  await post(paid);
  expect(errors).not.toHaveBeenCalled();
  vi.stubEnv("EGGHEAD_RECEIPT_OLD_PLANS_FROM", "1970-01-01T00:02:03Z");
  await post(invoice);
  // Rails still sends for an invoice without a plan, and nobody does for zero.
  const about = (object: Record<string, unknown>) =>
    post({ ...paid, data: { object: { id: "in_paid", customer: "cus_test", ...object } } });
  await about({ parent: null, amount_paid: 2500 });
  await about({ parent: { subscription_details: null }, amount_paid: 2500 });
  await about({ subscription: "sub_test", amount_paid: 0 });
  expect(errors).not.toHaveBeenCalled();
  await post(paid);
  const newer = { parent: { subscription_details: { subscription: "sub_test" } } };
  await about({ ...newer, amount_paid: 2500 });
  // An invoice nobody can read is never left out.
  await about({ customer: 7 });
  const alarm = [expect.stringMatching(/alert=receipt-not-sent .*"reason":"writes-blocked"/)];
  expect(errors.mock.calls).toEqual([alarm, alarm, alarm]);
  expect(deps.publish).not.toHaveBeenCalled();
});
const dispute = (type: string) => ({
  id: "evt_dispute",
  created: 125,
  livemode: true,
  type,
  data: { object: { id: "dp_test", charge: "ch_test" } },
});
it("tells a person about a dispute that comes while membership changes are off", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
  expect((await POST(signed(dispute("charge.dispute.created")))).status).toBe(200);
  expect(console.error).not.toHaveBeenCalled();
  expect((await POST(signed(dispute("charge.dispute.funds_withdrawn")))).status).toBe(200);
  expect(vi.mocked(console.error).mock.calls).toEqual([
    [
      `[egghead-subscriptions] alert=dispute-cancel-writes-blocked ${JSON.stringify({
        stripeEventId: "evt_dispute",
        message: DISPUTE_WRITES_BLOCKED,
      })}`,
    ],
  ]);
});
it("refuses a damaged active configuration and never runs the generic receiver with the new credential", async () => {
  deps.check.mockImplementationOnce(() => {
    throw Error("unavailable");
  });
  expect((await POST(signed())).status).toBe(503);
  const forward = vi.fn();
  const request = new Request(
    "https://egghead-web.vercel.app/api/coursebuilder/webhook/stripe",
    signed(),
  );
  expect(await handleSubscriptionDeletion(request, forward)).toBeNull();
  expect(forward).not.toHaveBeenCalled();
  expect(deps.publish).not.toHaveBeenCalled();
});
it("ignores workshops, unstamped orders and other tenants", async () => {
  await Promise.all(
    [
      { mode: "payment" },
      { metadata: {} },
      { metadata: { egghead_owner: "cb", site: "egghead.io" } },
      { metadata: { ...checkout.data.object.metadata, workshopId: "elsewhere" } },
    ].map(async (change) =>
      expect(
        (
          await POST(
            signed({ ...checkout, data: { object: { ...checkout.data.object, ...change } } }),
          )
        ).status,
      ).toBe(200),
    ),
  );
  expect(deps.load).not.toHaveBeenCalled();
  deps.load.mockRejectedValueOnce(new SubscriptionDataError("not-egghead", "another tenant"));
  expect((await POST(signed(update))).status).toBe(200);
  deps.route.mockResolvedValue({ stamp: { owner: "rails" } });
  await Promise.all(
    [invoice, update].map(async (event) => expect((await POST(signed(event))).status).toBe(200)),
  );
  expect(deps.publish).not.toHaveBeenCalled();
});
it("keeps accepting repeat orders while sales are paused, with one scoped id and no contact data", async () => {
  expect((await POST(signed())).status).toBe(200);
  expect((await POST(signed())).status).toBe(200);
  expect(deps.publish).toHaveBeenCalledTimes(2);
  const events = deps.publish.mock.calls.map(([event]) => event);
  expect(events[0]).toEqual(events[1]);
  expect(events[0]).toMatchObject({
    id: "egghead-web/evt_checkout",
    name: expect.stringMatching(/^egghead-web\//),
  });
  expect(JSON.stringify(events)).not.toContain("omit-me");
  expect(membershipTopic(NEW_SUBSCRIPTION_CREATED_EVENT)).toMatch(/^egghead-web\//);
});
it("isolates updates, paid invoices, cancellations and deletion wakeups in the shared environment", async () => {
  await Promise.all(
    [
      update,
      invoice,
      { ...update, type: "customer.subscription.deleted" },
      { ...update, type: "customer.deleted" },
    ].map(async (event) => {
      expect((await POST(signed(event))).status).toBe(200);
      expect(deps.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "egghead-web/" + event.id,
          name: expect.stringMatching(/^egghead-web\//),
        }),
      );
    }),
  );
  expect(deps.publish).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(deps.publish.mock.calls)).not.toContain("omit-me");
});
it("returns 503 for read and publish outages including an SDK validation error", async () => {
  deps.load.mockRejectedValueOnce(Error("outage"));
  expect((await POST(signed())).status).toBe(503);
  const parsed = z.string().safeParse(null);
  if (parsed.success) throw Error("expected fixture error");
  await Promise.all(
    [checkout, invoice, update, { ...update, type: "customer.subscription.deleted" }].map(
      async (event) => {
        deps.publish.mockRejectedValue(parsed.error);
        expect((await POST(signed(event))).status).toBe(503);
      },
    ),
  );
  expect(deps.hold).not.toHaveBeenCalled();
});
