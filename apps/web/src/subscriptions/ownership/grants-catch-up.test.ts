import { createShadowStripeEventsReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { catchUpGrantEvents, runGrantCatchUp } from "../grants/catch-up";
import { MemoryGrantStore } from "../grants/store";
import type { GrantDependencies } from "../grants/handler";
import { afterEach, describe, expect, it, vi } from "vitest";
const now = 1_800_000_000;
const event = {
  id: "evt_synthetic",
  type: "customer.subscription.updated",
  created: now - 10,
  data: { object: { id: "sub_synthetic" } },
};
async function* events() {
  yield event;
  yield event;
}
const retrieve: ShadowStripeReader["retrieve"] = async (resource) => {
  if (resource === "subscriptions")
    return {
      id: "sub_synthetic",
      customer: "cus_synthetic",
      status: "active",
      current_period_end: now + 3600,
      cancel_at_period_end: false,
      latest_invoice: "in_synthetic",
      items: {
        data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    };
  if (resource === "invoices")
    return {
      id: "in_synthetic",
      subscription: "sub_synthetic",
      paid: true,
      status: "paid",
      lines: {
        data: [
          {
            type: "subscription",
            subscription: "sub_synthetic",
            period: { start: now - 1, end: now + 3600 },
          },
        ],
      },
    };
  return { id: "cus_synthetic", metadata: {} };
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe("GET-only imported-grant catch-up", () => {
  it("pages real Events GETs and dry-run allocates no store", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [event], has_more: true }))
      .mockResolvedValueOnce(
        Response.json({
          data: [{ type: "unsupported.synthetic", id: "evt_other" }],
          has_more: false,
        }),
      );
    const stripe = createShadowStripeEventsReader("synthetic", request);
    expect(
      await catchUpGrantEvents({
        mode: "dry-run",
        stripe,
        from: now - 100,
        to: now,
        now: now * 1000,
      }),
    ).toMatchObject({ enumerated: 2, supported: 1, ignored: 1, complete: 0 });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, init] of request.mock.calls) {
      expect(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).toContain(
        "https://api.stripe.com/v1/events?",
      );
      expect(init).toMatchObject({ method: "GET", redirect: "error" });
    }
    const second = request.mock.calls[1]?.[0];
    expect(typeof second === "string" ? second : "").toContain("starting_after=evt_synthetic");
  });
  it("apply calls the real dispatcher with fresh per-event dependencies and dedupes", async () => {
    const store = new MemoryGrantStore(new Map([["sub_synthetic", ["7"]]]), [
      {
        id: "grant_synthetic",
        sourceId: "7",
        beneficiary: "user_synthetic",
        expiresAt: now,
        deleted: false,
        organizationGrant: false,
        teamBilling: false,
      },
    ]);
    const stripe: ShadowStripeReader = { retrieve, events, subscriptions: async () => [] };
    const configure = vi.fn(
      (): GrantDependencies => ({
        erasureSupportKey: "synthetic_configured_key",
        store,
        stripe,
        catalogue: { products: ["prod_synthetic"], prices: ["price_synthetic"] },
        log: () => {},
      }),
    );
    expect(
      await catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure,
        stripe,
        from: now - 100,
        to: now,
        now: now * 1000,
      }),
    ).toMatchObject({ complete: 1, duplicate: 1 });
    expect(configure).toHaveBeenCalledTimes(2);
    expect(store.grants.get("grant_synthetic")?.expiresAt).toBe(now + 3600);
    expect(store.receipts.size).toBe(1);
  });
  it("fails closed before listing when the start is outside the 29-day retention safety margin", async () => {
    const stripe = { events: vi.fn(events) };
    await expect(
      catchUpGrantEvents({
        mode: "dry-run",
        stripe,
        from: now - 29 * 86400 - 1,
        to: now,
        now: now * 1000,
      }),
    ).rejects.toThrow("retention");
    expect(stripe.events).not.toHaveBeenCalled();
  });
  it("CLI defaults dry-run and refuses unapproved apply before a GET or client", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const request = vi.fn<typeof fetch>(async () => Response.json({ data: [], has_more: false }));
    vi.stubGlobal("fetch", request);
    const args = ["--from", new Date((now - 100) * 1000).toISOString()];
    expect(await runGrantCatchUp({ STRIPE_SHADOW_READ_KEY: "synthetic" }, args)).toMatchObject({
      mode: "dry-run",
      enumerated: 0,
    });
    request.mockClear();
    await expect(
      runGrantCatchUp({ STRIPE_SHADOW_READ_KEY: "synthetic" }, [...args, "--apply"]),
    ).rejects.toThrow("not approved");
    expect(request).not.toHaveBeenCalled();
  });
});
