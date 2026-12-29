import { afterEach, describe, expect, it, vi } from "vitest";
import type { RenewalRecipient } from "../renewal/recipient";
import type { ReceiptDelivery } from "./delivery";
import { receiptEmail } from "./email";
import rails from "./fixtures/rails-rendered.json";
import type { ReceiptJournalState } from "./journal";
import { membershipTopic } from "../membership-events";
import { BILLING_SIGNAL_EVENT, OLD_PLAN_RECEIPT_EVENT } from "../webhook-contract";
import {
  attemptReceipt,
  handleReceiptEvent,
  RECEIPT_RECIPIENT_WAITS,
  type ReceiptDeps,
  type ReceiptEvent,
  type ReceiptPrepare,
} from "./handler";

const owner: RenewalRecipient = {
  userId: "owner",
  legacyUserId: null,
  email: "owner@example.invalid",
  firstName: "Owner",
};
const catalogue = { prices: ["price_pro_annual", "price_pro_quarterly"], products: [] };
const PAID_AT = 1_796_493_600;

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_synthetic",
    status: "paid",
    amount_paid: 25_000,
    currency: "usd",
    customer: "cus_synthetic",
    subscription: "sub_synthetic",
    billing_reason: "subscription_create",
    status_transitions: { paid_at: PAID_AT },
    ...overrides,
  };
}
function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_synthetic",
    customer: "cus_synthetic",
    created: 1_790_000_000,
    metadata: { site: "egghead.io" },
    items: { data: [{ price: { id: "price_pro_annual", recurring: { interval: "year" } } }] },
    ...overrides,
  };
}
function event(routedTo: "cb" | "rails" = "cb", type = "invoice.payment_succeeded"): ReceiptEvent {
  return {
    name: membershipTopic(BILLING_SIGNAL_EVENT),
    data: {
      stripeEvent: {
        id: "evt_synthetic",
        data: { object: { id: "sub_synthetic", customer: "cus_synthetic" } },
      },
      routing: {
        stamp: {
          eventId: "evt_synthetic",
          owner: routedTo,
          basis: "customer_timeline",
          markerGeneration: 1,
          decidedAt: 1,
        },
        eventCreated: PAID_AT,
        stripeCustomerId: "cus_synthetic",
      },
      signal: { type, objectId: "in_synthetic" },
    },
  };
}

/** A plan Rails still bills, whose receipt the webhook has found to be ours. */
const oldPlanEvent = (): ReceiptEvent => ({
  ...event("rails"),
  name: membershipTopic(OLD_PLAN_RECEIPT_EVENT),
});

/** Inngest-like memoization: a replayed run returns each finished step's stored result. */
function memo() {
  const done = new Map<string, unknown>();
  const names: string[] = [];
  const run = async (name: string, work: () => Promise<unknown>) => {
    names.push(name);
    if (done.has(name)) return done.get(name);
    const value = await work();
    done.set(name, value);
    return value;
  };
  return { run, names, forget: () => done.clear() };
}

function world(
  input: {
    invoice?: unknown;
    subscription?: unknown;
    recipient?: RenewalRecipient | null;
    /** Reads miss a row another run committed: only the claim can see it. */
    staleReads?: boolean;
  } = {},
) {
  const states = new Map<string, ReceiptJournalState>();
  // send is the provider call: the only work between the claim and the record.
  const send = vi.fn<() => Promise<ReceiptDelivery>>(async () => "sent");
  const prepare = vi.fn<ReceiptPrepare>(async () => ({ status: "ready", deliver: send }));
  const recipientRead = vi.fn(async () => recipient);
  const release = vi.fn(async (id: string) => {
    if (states.get(id) !== "claimed") throw new Error("not claimed");
    states.set(id, "released");
  });
  const sleep = vi.fn(async () => undefined);
  let recipient = input.recipient === undefined ? owner : input.recipient;
  const deps: ReceiptDeps = {
    writesAllowed: () => true,
    enabled: () => true,
    invoice: async () => input.invoice ?? invoice(),
    subscription: async () => input.subscription ?? subscription(),
    open: async () => ({
      journal: {
        state: async (id) => (input.staleReads ? null : (states.get(id) ?? null)),
        claim: async (id) => {
          const state = states.get(id);
          if (state !== undefined && state !== "released") return false;
          states.set(id, "claimed");
          return true;
        },
        release,
        complete: async (id, state) => {
          states.set(id, state);
        },
      },
      recipient: recipientRead,
      prepare,
      close: async () => undefined,
    }),
    sleep,
    catalogue,
  };
  return {
    deps,
    states,
    send,
    prepare,
    release,
    recipientRead,
    sleep,
    setRecipient: (value: RenewalRecipient | null) => {
      recipient = value;
    },
  };
}

const logs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  logs.length = 0;
});
function captureLogs() {
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
}

describe("CB payment receipt", () => {
  it("mails the owner once with Rails' first-invoice facts and logs receipt_sent", async () => {
    captureLogs();
    const { deps, send, prepare, states } = world();
    const result = await handleReceiptEvent(event(), memo().run, deps);
    expect(result).toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]).toEqual([
      owner,
      { amountPaid: 25_000, paidAt: PAID_AT, first: true, interval: "year" },
      1_790_000_000,
    ]);
    expect(states.get("in_synthetic")).toBe("sent");
    const sent = logs.find((line) => line.includes("receipt=subscription.receipt_sent"));
    expect(sent).toContain('"stripeInvoiceId":"in_synthetic"');
    expect(sent).toContain('"stripeCustomerId":"cus_synthetic"');
    expect(sent).not.toContain("owner@example.invalid");
  });
  it("receipts a discounted first payment once at the amount collected", async () => {
    captureLogs();
    const { deps, send, prepare, states } = world({
      invoice: invoice({
        subtotal: 15_000,
        total: 14_001,
        amount_paid: 14_001,
        discounts: ["discount"],
        total_discount_amounts: [{ amount: 999, discount: "discount" }],
      }),
      subscription: subscription({
        metadata: { site: "egghead.io", egghead_owner: "cb", egghead_discount: "accepted" },
        discounts: [],
      }),
    });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "sent" });
    const facts = prepare.mock.calls[0]?.[1];
    expect(facts).toMatchObject({ first: true, amountPaid: 14_001 });
    expect(facts && receiptEmail(owner.email, facts).text).toContain("$140.01");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "sent-replay" });
    expect(states.size).toBe(1);
    expect(send).toHaveBeenCalledOnce();
  });
  it.each([
    ["subscription_cycle", false],
    ["subscription_update", false],
    ["subscription_create", true],
  ])("billing_reason %s is first=%s", async (reason, first) => {
    const { deps, prepare } = world({ invoice: invoice({ billing_reason: reason }) });
    await handleReceiptEvent(event(), memo().run, deps);
    expect(prepare.mock.calls[0]?.[1].first).toBe(first);
  });
  it("never mails twice: a replay of the same run, a redelivery, and a claimed-but-crashed send", async () => {
    const { deps, send, states } = world();
    const steps = memo();
    await handleReceiptEvent(event(), steps.run, deps);
    // Replay: memoized steps answer, nothing runs again.
    await handleReceiptEvent(event(), steps.run, deps);
    // Redelivery: a fresh run finds the sent row and reports the receipt again, unmailed.
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "sent-replay",
    });
    expect(send).toHaveBeenCalledTimes(1);
    // A crash after the claim leaves `claimed`: never mailed again.
    states.set("in_synthetic", "claimed");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "stuck-claimed",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("a Rails-owned event sends nothing and reads nothing", async () => {
    const { deps, send } = world();
    const invoiceRead = vi.spyOn(deps, "invoice");
    expect(await handleReceiptEvent(event("rails"), memo().run, deps)).toEqual({
      status: "not-owner",
    });
    expect(invoiceRead).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    ["a zero-amount invoice", invoice({ amount_paid: 0 }), "receipt-zero-amount"],
    ["an unpaid invoice", invoice({ status: "open" }), "receipt-invoice-unpaid"],
    ["an invoice paid by hand", invoice({ paid_out_of_band: true }), "receipt-paid-by-hand"],
    ["another currency", invoice({ currency: "eur" }), "receipt-currency-unsupported"],
    ["another subscription", invoice({ subscription: "sub_other" }), "receipt-invoice-mismatch"],
    ["another customer", invoice({ customer: "cus_other" }), "receipt-invoice-mismatch"],
  ])("%s sends nothing", async (_case, raw, reason) => {
    const { deps, send } = world({ invoice: raw });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "skipped",
      reason,
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("another site's plan sends nothing and raises no alarm, whatever its currency", async () => {
    captureLogs();
    const { deps, send } = world({
      invoice: invoice({ currency: "eur" }),
      subscription: subscription({
        items: { data: [{ price: { id: "price_other", recurring: { interval: "year" } } }] },
      }),
    });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "skipped",
      reason: "receipt-not-egghead",
    });
    expect(send).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("alert="))).toBe(false);
  });
  it.each([
    ["writes blocked", { writesAllowed: () => false }],
    ["sending disabled", { enabled: () => false }],
  ])("%s sends nothing and reads no invoice", async (_case, override) => {
    const { deps, send } = world();
    const invoiceRead = vi.spyOn(deps, "invoice");
    const result = await handleReceiptEvent(event(), memo().run, { ...deps, ...override });
    expect(result.status).toBe("skipped");
    expect(invoiceRead).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("only invoice.payment_succeeded mails", async () => {
    const { deps, send } = world();
    await handleReceiptEvent(event("cb", "invoice.paid"), memo().run, deps);
    expect(send).not.toHaveBeenCalled();
  });
  it("a first invoice waits for the owner's row, then mails", async () => {
    const { deps, send, sleep, setRecipient } = world({ recipient: null });
    sleep.mockImplementation(async () => {
      setRecipient(owner);
    });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "sent" });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("a first invoice whose owner never appears alerts after the bounded waits", async () => {
    captureLogs();
    const { deps, send, sleep } = world({ recipient: null });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "skipped",
      reason: "owner-missing",
    });
    expect(sleep).toHaveBeenCalledTimes(RECEIPT_RECIPIENT_WAITS);
    expect(send).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("alert=receipt-owner-missing"))).toBe(true);
  });
  it("a renewal with no owner alerts at once and never waits", async () => {
    const { deps, sleep, send } = world({
      recipient: null,
      invoice: invoice({ billing_reason: "subscription_cycle" }),
    });
    expect((await handleReceiptEvent(event(), memo().run, deps)).status).toBe("skipped");
    expect(sleep).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("a provider failure after the claim is ambiguous and never retried", async () => {
    captureLogs();
    const { deps, send, states } = world();
    send.mockRejectedValueOnce(new Error("network"));
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "ambiguous" });
    expect(states.get("in_synthetic")).toBe("ambiguous");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "ambiguous" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(logs.some((line) => line.includes("alert=receipt-ambiguous"))).toBe(true);
  });
  it("no step result carries the owner's email", async () => {
    const { deps } = world();
    const steps = memo();
    const results: unknown[] = [];
    await handleReceiptEvent(
      event(),
      async (name, work) => {
        const value = await steps.run(name, work);
        results.push(value);
        return value;
      },
      deps,
    );
    expect(JSON.stringify(results)).not.toContain("owner@example.invalid");
  });
  it("a replay that finds the receipt sent logs receipt_sent as a replay, not a duplicate", async () => {
    captureLogs();
    const { deps, send, states } = world();
    states.set("in_synthetic", "sent");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({
      status: "sent-replay",
    });
    expect(send).not.toHaveBeenCalled();
    const sent = logs.find((line) => line.includes("receipt=subscription.receipt_sent"));
    expect(sent).toContain('"replay":"journal"');
    expect(sent).toContain('"stripeInvoiceId":"in_synthetic"');
    expect(logs.some((line) => line.includes("receipt-duplicate"))).toBe(false);
  });
  it.each([
    ["the suppression lookup", new Error("suppression lookup unavailable")],
    ["rendering", new Error("Expected whole cents")],
  ])(
    "an error in %s throws before the claim, so the step retries and mails",
    async (_case, error) => {
      const { deps, send, prepare, states } = world();
      const steps = memo();
      prepare.mockRejectedValueOnce(error);
      await expect(handleReceiptEvent(event(), steps.run, deps)).rejects.toThrow(error.message);
      expect(states.has("in_synthetic")).toBe(false);
      expect(send).not.toHaveBeenCalled();
      // Inngest retries the failed step; it was never memoized.
      expect(await handleReceiptEvent(event(), steps.run, deps)).toEqual({ status: "sent" });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["disabled", "erased"] as const)(
    "a %s owner is recorded without a provider call",
    async (status) => {
      const { deps, send, prepare, states } = world();
      prepare.mockResolvedValueOnce({ status });
      expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status });
      expect(states.get("in_synthetic")).toBe(status);
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("a provider refusal (401, 403, 429) releases the claim and throws; the retry takes it back and mails", async () => {
    const { deps, send, states } = world();
    const steps = memo();
    send.mockResolvedValueOnce("refused");
    await expect(handleReceiptEvent(event(), steps.run, deps)).rejects.toThrow(
      "Receipt provider refused the request; claim released",
    );
    expect(states.get("in_synthetic")).toBe("released");
    expect(await handleReceiptEvent(event(), steps.run, deps)).toEqual({ status: "sent" });
    expect(states.get("in_synthetic")).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("a refusal whose release fails leaves the claim, and the retry never mails", async () => {
    const { deps, send, release, states } = world();
    const steps = memo();
    send.mockResolvedValueOnce("refused");
    release.mockRejectedValueOnce(new Error("connection lost"));
    await expect(handleReceiptEvent(event(), steps.run, deps)).rejects.toThrow("connection lost");
    expect(states.get("in_synthetic")).toBe("claimed");
    expect(await handleReceiptEvent(event(), steps.run, deps)).toEqual({
      status: "stuck-claimed",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("a quarterly price (month, interval_count 3) gets Rails' wording for it", async () => {
    const quarterly = rails.rendered.find((fixture) => fixture.interval_count === 3);
    expect(quarterly?.subject).toBe("A new month to learn with egghead.io");
    const { deps, prepare } = world({
      invoice: invoice({ billing_reason: "subscription_cycle", amount_paid: 12_000 }),
      subscription: subscription({
        items: {
          data: [
            {
              price: {
                id: "price_pro_quarterly",
                recurring: { interval: "month", interval_count: 3 },
              },
            },
          ],
        },
      }),
    });
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "sent" });
    const facts = prepare.mock.calls[0]?.[1];
    expect(facts?.interval).toBe("month");
    expect(facts && receiptEmail("owner@example.invalid", facts).subject).toBe(quarterly?.subject);
  });
  it.each([
    ["sent", "sent-replay"],
    ["erased", "erased"],
    ["disabled", "disabled"],
    ["rejected", "rejected"],
    ["ambiguous", "ambiguous"],
    ["claimed", "stuck-claimed"],
  ] as const)(
    "a %s journal row answers before any owner or suppression read: %s",
    async (state, outcome) => {
      captureLogs();
      // The owner is gone now: a replay must not alert owner-missing.
      const { deps, send, prepare, recipientRead, sleep, states } = world({ recipient: null });
      states.set("in_synthetic", state);
      expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: outcome });
      expect(recipientRead).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
      expect(logs.some((line) => line.includes("receipt-owner-missing"))).toBe(false);
    },
  );
  it("a released row goes on to the owner, prepare and one send", async () => {
    const { deps, send, states } = world();
    states.set("in_synthetic", "released");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("a retried send step that finds its own row sent replays before any owner or suppression read", async () => {
    // The journal step memoized null; the send step mailed, then crashed before its result
    // was stored. Inngest retries only the send step.
    const { deps, send, prepare, recipientRead, states } = world();
    states.set("in_synthetic", "sent");
    const ports = await deps.open();
    const planned = {
      kind: "receipt" as const,
      facts: { amountPaid: 25_000, paidAt: PAID_AT, first: true, interval: "year" },
      invoiceId: "in_synthetic",
      subscriptionId: "sub_synthetic",
      customerId: "cus_synthetic",
      subscriptionCreated: 1_790_000_000,
    };
    expect(await attemptReceipt(ports, planned)).toBe("sent-replay");
    expect(recipientRead).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("the claim decides, not the pre-read: a row another run committed stops the send", async () => {
    const { deps, send, states } = world({ staleReads: true });
    states.set("in_synthetic", "claimed");
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "duplicate" });
    expect(send).not.toHaveBeenCalled();
    expect(states.get("in_synthetic")).toBe("claimed");
  });
});

const alarm = (reason: string) =>
  expect.stringMatching(new RegExp(`alert=receipt-not-sent .*"reason":"${reason}"`));
describe("the receipt for a plan Rails still bills", () => {
  it("is sent once, like any other", async () => {
    captureLogs();
    const { deps, send } = world({ invoice: invoice({ billing_reason: "subscription_cycle" }) });
    expect(await handleReceiptEvent(oldPlanEvent(), memo().run, deps)).toEqual({ status: "sent" });
    expect(await handleReceiptEvent(oldPlanEvent(), memo().run, deps)).toEqual({
      status: "sent-replay",
    });
    expect(send).toHaveBeenCalledOnce();
    expect(logs.some((line) => line.includes("alert="))).toBe(false);
  });
  it.each([
    ["membership changes are off", { writesAllowed: () => false }, "writes-blocked"],
    ["sending is off", { enabled: () => false }, "disabled"],
  ])("raises an alarm when %s, because Rails is silent", async (_case, override, reason) => {
    captureLogs();
    const { deps, send } = world();
    const result = await handleReceiptEvent(oldPlanEvent(), memo().run, { ...deps, ...override });
    expect(result).toEqual({ status: "skipped", reason });
    expect(send).not.toHaveBeenCalled();
    expect(logs).toEqual([alarm(reason)]);
  });
  it("raises it too when sending is switched off just before the mail", async () => {
    captureLogs();
    const { deps, prepare } = world();
    prepare.mockResolvedValueOnce({ status: "disabled" });
    expect(await handleReceiptEvent(oldPlanEvent(), memo().run, deps)).toEqual({
      status: "disabled",
    });
    expect(logs).toEqual([alarm("disabled")]);
  });
  it.each([
    ["disabled", ["receipt=receipt-disabled"], ["alert=receipt-not-sent"]],
    ["rejected", ["alert=receipt-rejected"], ["alert=receipt-rejected"]],
    ["ambiguous", ["alert=receipt-ambiguous"], ["alert=receipt-ambiguous"]],
    ["erased", ["receipt=receipt-erased"], ["receipt=receipt-erased"]],
  ] as const)(
    "says what became of a receipt whose first run ended before it could: %s",
    async (state, ours, old) => {
      captureLogs();
      const { deps, send, states } = world();
      states.set("in_synthetic", state);
      await handleReceiptEvent(event(), memo().run, deps);
      await handleReceiptEvent(oldPlanEvent(), memo().run, deps);
      expect(send).not.toHaveBeenCalled();
      expect(logs).toEqual([...ours, ...old].map((line) => expect.stringContaining(line)));
    },
  );
  it("raises an alarm for a plan our catalogue doesn't know, and only then", async () => {
    captureLogs();
    const other = { data: [{ price: { id: "price_other", recurring: { interval: "year" } } }] };
    const { deps, send } = world({ subscription: subscription({ items: other }) });
    await handleReceiptEvent(oldPlanEvent(), memo().run, deps);
    await handleReceiptEvent(event(), memo().run, deps);
    expect(send).not.toHaveBeenCalled();
    expect(logs).toEqual([
      expect.stringContaining("alert=receipt-not-egghead"),
      expect.stringContaining("receipt=receipt-not-egghead"),
    ]);
  });
  it.each([
    ["no money", { amount_paid: 0 }],
    ["money that didn't go through Stripe", { paid_out_of_band: true }],
  ])("stays quiet about %s, like Rails", async (_case, change) => {
    captureLogs();
    const { deps, send } = world({ invoice: invoice(change) });
    await handleReceiptEvent(oldPlanEvent(), memo().run, deps);
    expect(send).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("alert="))).toBe(false);
  });
});
