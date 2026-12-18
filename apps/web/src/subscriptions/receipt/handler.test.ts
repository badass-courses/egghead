import { afterEach, describe, expect, it, vi } from "vitest";
import type { JournalState } from "../renewal/journal";
import type { RenewalRecipient } from "../renewal/recipient";
import {
  handleReceiptEvent,
  RECEIPT_RECIPIENT_WAITS,
  type ReceiptDeps,
  type ReceiptEvent,
  type ReceiptSend,
} from "./handler";

const owner: RenewalRecipient = {
  userId: "owner",
  legacyUserId: null,
  email: "owner@example.invalid",
  firstName: "Owner",
};
const catalogue = { prices: ["price_pro_annual"], products: [] };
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
  input: { invoice?: unknown; subscription?: unknown; recipient?: RenewalRecipient | null } = {},
) {
  const states = new Map<string, JournalState>();
  const send = vi.fn<ReceiptSend>(async () => ({ status: "sent" as const }));
  const sleep = vi.fn(async () => undefined);
  let recipient = input.recipient === undefined ? owner : input.recipient;
  const deps: ReceiptDeps = {
    writesAllowed: () => true,
    enabled: () => true,
    invoice: async () => input.invoice ?? invoice(),
    subscription: async () => input.subscription ?? subscription(),
    open: async () => ({
      journal: {
        state: async (id) => states.get(id) ?? null,
        claim: async (id) => {
          if (states.has(id)) return false;
          states.set(id, "claimed");
          return true;
        },
        complete: async (id, state) => {
          states.set(id, state);
        },
      },
      recipient: async () => recipient,
      send,
      close: async () => undefined,
    }),
    sleep,
    catalogue,
  };
  return {
    deps,
    states,
    send,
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
    const { deps, send, states } = world();
    const result = await handleReceiptEvent(event(), memo().run, deps);
    expect(result).toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual([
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
  it.each([
    ["subscription_cycle", false],
    ["subscription_update", false],
    ["subscription_create", true],
  ])("billing_reason %s is first=%s", async (reason, first) => {
    const { deps, send } = world({ invoice: invoice({ billing_reason: reason }) });
    await handleReceiptEvent(event(), memo().run, deps);
    expect(send.mock.calls[0]?.[1].first).toBe(first);
  });
  it("never mails twice: a replay of the same run, a redelivery, and a claimed-but-crashed send", async () => {
    const { deps, send, states } = world();
    const steps = memo();
    await handleReceiptEvent(event(), steps.run, deps);
    // Replay: memoized steps answer, nothing runs again.
    await handleReceiptEvent(event(), steps.run, deps);
    // Redelivery: a fresh run finds the journal row.
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "duplicate" });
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
  it("a subscription outside the egghead catalogue sends nothing", async () => {
    const { deps, send } = world({
      subscription: subscription({
        items: { data: [{ price: { id: "price_other", recurring: { interval: "year" } } }] },
      }),
    });
    expect((await handleReceiptEvent(event(), memo().run, deps)).status).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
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
    expect(await handleReceiptEvent(event(), memo().run, deps)).toEqual({ status: "duplicate" });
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
});
