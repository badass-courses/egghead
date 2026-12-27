import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logFingerprint } from "../alerts";
import { dispatchGrantEvent, type GrantDependencies } from "../grants/handler";
import { MemoryGrantStore } from "../grants/store";
import type { ShadowEvent } from "../shadow/projection";
import type { ShadowStripeReader } from "../shadow/stripe-reader";

const DAY = 86400;
const START = 1_800_000_000;
/** Stripe ended the plan 15 days after the failed renewal. */
const ENDED = START + 15 * DAY;
const PAID = ENDED + 3 * DAY;
const END_OF_PERIOD = START + 30 * DAY;

function setup() {
  const state = {
    subscription: {
      id: "sub_1",
      customer: "cus_1",
      status: "canceled",
      metadata: {},
      current_period_start: START,
      current_period_end: END_OF_PERIOD,
      ended_at: ENDED as number | null,
      latest_invoice: "in_1",
      pause_collection: null,
      items: { data: [{ quantity: 1, price: { id: "price_1", product: "prod_1" } }] },
    },
    customer: { id: "cus_1", metadata: {} as Record<string, string>, deleted: false },
    site: "egghead.io",
  };
  const retrieve = vi.fn<ShadowStripeReader["retrieve"]>(async (resource) => {
    switch (resource) {
      case "subscriptions":
        return state.subscription;
      case "customers":
        return state.customer;
      case "products":
        return { id: "prod_1", metadata: { site: state.site } };
      case "invoices":
        return {
          id: "in_1",
          subscription: "sub_1",
          status: "paid",
          paid: true,
          lines: {
            data: [
              {
                type: "subscription",
                subscription: "sub_1",
                period: { start: START, end: END_OF_PERIOD },
              },
            ],
          },
        };
      default:
        throw new Error("Unexpected read");
    }
  });
  const stripe: ShadowStripeReader = {
    retrieve,
    subscriptions: async () => [state.subscription],
    events: async function* () {},
  };
  const store = new MemoryGrantStore(new Map([["sub_1", ["7"]]]), [
    {
      id: "person",
      sourceId: "7",
      beneficiary: "person",
      organizationGrant: false,
      teamBilling: false,
      expiresAt: ENDED,
      deleted: false,
    },
  ]);
  const deps: GrantDependencies = {
    store,
    stripe,
    catalogue: { products: ["prod_1"], prices: ["price_1"] },
    erasureSupportKey: "synthetic_key",
    log: vi.fn(),
  };
  const pay = (invoice: Record<string, unknown> = {}, type: ShadowEvent["type"] = "invoice.paid") =>
    dispatchGrantEvent(
      {
        id: "evt_paid",
        type,
        created: PAID,
        data: {
          object: {
            id: "in_1",
            subscription: "sub_1",
            amount_paid: 2500,
            paid_out_of_band: false,
            status_transitions: { paid_at: PAID },
            ...invoice,
          },
        },
      },
      deps,
      (PAID + 60) * 1000,
    );
  return { state, store, deps, retrieve, pay };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});
const alerts = () =>
  vi
    .mocked(console.error)
    .mock.calls.flat()
    .filter((line) => String(line).includes("alert="));
const alarm = `[egghead-subscriptions] alert=payment-after-end ${JSON.stringify({ invoice: logFingerprint("in_1") })}`;

describe("a payment for a plan that had already ended", () => {
  it("raises one alarm without ids, and access stays closed", async () => {
    const f = setup();
    expect(await f.pay()).toMatchObject({ status: "complete", receipt: { paidAfterEnd: true } });
    expect((await f.pay()).status).toBe("duplicate");
    expect(alerts()).toEqual([alarm]);
    expect(alarm).not.toMatch(/in_1|sub_1|cus_1/);
    expect(f.store.grants.get("person")?.expiresAt).toBe(ENDED);
  });

  it("covers a plan whose customer CourseBuilder owns", async () => {
    const f = setup();
    f.state.customer.metadata = {
      egghead_owner: "cb",
      egghead_owner_timeline: "cb@0",
      egghead_owner_generation: "1",
    };
    expect(await f.pay()).toMatchObject({ receipt: { projectionReason: "not-rails-owner" } });
    expect(alerts()).toEqual([alarm]);
  });

  it("covers a plan whose customer was deleted in Stripe", async () => {
    const f = setup();
    f.state.customer.deleted = true;
    expect(await f.pay()).toMatchObject({
      receipt: { projectionReason: "not-rails-owner", unresolvedDeletedCustomers: 1 },
    });
    expect(alerts()).toEqual([alarm]);
  });

  it("raises it when the event doesn't say whether the invoice was marked by hand", async () => {
    const f = setup();
    await f.pay({ paid_out_of_band: undefined });
    expect(alerts()).toEqual([alarm]);
  });

  it("uses the event's own time when the invoice has none", async () => {
    const f = setup();
    await f.pay({ status_transitions: null });
    expect(alerts()).toEqual([alarm]);
  });

  it("raises it when the event can't be handled yet, and not again when it is", async () => {
    const f = setup();
    delete f.deps.erasureSupportKey;
    expect(await f.pay()).toMatchObject({
      receipt: { paidAfterEnd: true, parked: { reason: "config_missing_key" } },
    });
    expect(alerts()).toEqual([alarm]);
    f.deps.erasureSupportKey = "synthetic_key";
    const resolved = await dispatchGrantEvent(
      {
        id: "evt_paid",
        type: "invoice.paid",
        created: PAID,
        data: {
          object: {
            id: "in_1",
            subscription: "sub_1",
            amount_paid: 2500,
            status_transitions: { paid_at: PAID },
          },
        },
      },
      f.deps,
      (PAID + 120) * 1000,
      { operator: "automatic_config_recovery", kind: "config_recovery", source: "catch_up" },
    );
    expect(resolved).toMatchObject({ status: "complete", receipt: { paidAfterEnd: true } });
    expect(alerts()).toEqual([alarm]);
  });

  it("raises it once when the first delivery fails", async () => {
    const f = setup();
    f.retrieve.mockRejectedValueOnce(new Error("synthetic outage"));
    await expect(f.pay()).rejects.toThrow("outage");
    expect(alerts()).toEqual([]);
    await f.pay();
    expect(alerts()).toEqual([alarm]);
  });
});

describe("stays quiet", () => {
  it.each([
    ["the payment came before the end and its event is late", { paid_at: ENDED - 10 }],
    ["our own code cancelled the plan right after the payment", { paid_at: ENDED - 1 }],
    ["both happened within a minute", { paid_at: ENDED + 60 }],
  ])("when %s", async (_name, status_transitions) => {
    const f = setup();
    expect((await f.pay({ status_transitions })).status).toBe("complete");
    expect(alerts()).toEqual([]);
  });

  it("but not a second longer than that minute", async () => {
    const f = setup();
    await f.pay({ status_transitions: { paid_at: ENDED + 61 } });
    expect(alerts()).toEqual([alarm]);
  });

  it.each([
    ["nothing was paid", { amount_paid: 0 }],
    ["somebody marked the invoice as paid by hand", { paid_out_of_band: true }],
    ["the invoice has a shape we don't know", { amount_paid: undefined }],
  ])("when %s", async (_name, invoice) => {
    const f = setup();
    expect((await f.pay(invoice)).status).toBe("complete");
    expect(alerts()).toEqual([]);
  });

  it("while the plan runs", async () => {
    const f = setup();
    f.state.subscription.status = "active";
    f.state.subscription.ended_at = null;
    await f.pay();
    expect(alerts()).toEqual([]);
    expect(f.store.grants.get("person")?.expiresAt).toBe(END_OF_PERIOD);
  });

  it("for the second event of the same payment", async () => {
    const f = setup();
    await f.pay({}, "invoice.payment_succeeded");
    expect(alerts()).toEqual([]);
  });

  it("for another site's plan", async () => {
    const f = setup();
    f.state.site = "synthetic.invalid";
    expect(await f.pay()).toMatchObject({ receipt: { projectionReason: "not-egghead" } });
    expect(alerts()).toEqual([]);
  });
});
