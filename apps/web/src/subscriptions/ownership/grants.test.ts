import { createHmac, createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { dispatchGrantEvent, handleGrantRequest, type GrantDependencies } from "../grants/handler";
import { grantWriterEnabled } from "../grants/policy";
import { MemoryGrantStore } from "../grants/store";
import { replayGrantCopy } from "../grants/replay";
import { planGrantMapping } from "../grants/mapping";
import { readRecordedStripeEvent } from "../grants/collect-replay";
import { createPauseWaiverPolicy } from "../grants/pause-waivers";
import { createTeamPeriodReader } from "../grants/team-period";
import { ReplayLineageFacts } from "../grants/replay-lineage";
import { catchUpGrantEvents } from "../grants/catch-up";
import { strictPaidThroughRule } from "../ownership/access-rule";
import type { ShadowEvent } from "../shadow/projection";
import type { ShadowStripeReader } from "../shadow/stripe-reader";

const now = 1_800_000_000;
const before = now + 100;
const end = now + 1000;
const catalogue = { products: ["prod_synthetic"], prices: ["price_synthetic"] };
const syntheticHash = (value: string) => createHash("sha256").update(value).digest("hex");
function emptyRequest() {
  return new Request("https://synthetic.invalid", { method: "POST", body: "{}" });
}
const grant = (id = "grant_synthetic", sourceId = "7", organizationGrant = false) => ({
  id,
  sourceId,
  beneficiary: id,
  organizationGrant,
  teamBilling: false,
  expiresAt: before,
  deleted: false,
});
const subscription = (changes: Record<string, unknown> = {}) => ({
  id: "sub_synthetic",
  customer: "cus_synthetic",
  status: "active",
  metadata: {},
  current_period_end: end,
  current_period_start: now - 10,
  cancel_at_period_end: false,
  latest_invoice: "in_synthetic",
  pause_collection: null,
  items: { data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }] },
  ...changes,
});
function event(type: ShadowEvent["type"], id = "evt_synthetic"): ShadowEvent {
  return {
    id,
    type,
    created: now - 1,
    data: {
      object: {
        id: type.startsWith("customer.subscription.")
          ? "sub_synthetic"
          : type === "customer.deleted"
            ? "cus_synthetic"
            : type.startsWith("charge.dispute.")
              ? "dp_synthetic"
              : type === "charge.refunded"
                ? "ch_synthetic"
                : "in_synthetic",
        subscription: "sub_synthetic",
        charge: "ch_synthetic",
        metadata: {},
      },
    },
  };
}
function setup(changes: Record<string, unknown> = {}) {
  const state: {
    subscription: ReturnType<typeof subscription>;
    invoicePaid: boolean;
    invoiceStatus: string;
    autoAdvance: boolean;
    invoiceCreated: number;
    invoiceStart: number;
    nextPaymentAttempt: number | null;
    voidInvoice: boolean;
    invoiceEnd: number;
    invoiceSubscription: string;
    lineSubscription: string;
    customerMetadata: Record<string, unknown>;
  } = {
    subscription: subscription(changes),
    invoicePaid: true,
    invoiceStatus: "",
    autoAdvance: true,
    invoiceCreated: now - 1,
    invoiceStart: now - 10,
    nextPaymentAttempt: now + 3600,
    voidInvoice: false,
    invoiceEnd: end,
    invoiceSubscription: "sub_synthetic",
    lineSubscription: "sub_synthetic",
    customerMetadata: {},
  };
  const retrieve = vi.fn(async (resource: string, _id: string): Promise<unknown> => {
    switch (resource) {
      case "subscriptions":
        return state.subscription;
      case "customers":
        return { id: "cus_synthetic", metadata: state.customerMetadata };
      case "products":
        return { id: "prod_synthetic", metadata: { site: "egghead.io" } };
      case "charges":
        return { id: "ch_synthetic", invoice: "in_synthetic" };
      case "invoices":
        return {
          id: _id,
          subscription: state.invoiceSubscription,
          paid: state.invoicePaid,
          auto_advance: state.autoAdvance,
          created: state.invoiceCreated,
          next_payment_attempt: state.nextPaymentAttempt,
          payment_intent: "pi_synthetic",
          status:
            state.invoiceStatus ||
            (state.voidInvoice ? "void" : state.invoicePaid ? "paid" : "open"),
          lines: {
            data: [
              {
                type: "subscription",
                subscription: state.lineSubscription,
                period: { start: state.invoiceStart, end: state.invoiceEnd },
              },
            ],
          },
        };
      default:
        throw new Error("Unexpected synthetic read");
    }
  });
  const stripe: ShadowStripeReader = {
    retrieve,
    subscriptions: async () => [state.subscription],
    events: async function* () {},
  };
  const store = new MemoryGrantStore(new Map([["sub_synthetic", ["7"]]]), [grant()]);
  const log = vi.fn();
  const deps: GrantDependencies = {
    erasureSupportKey: "synthetic_configured_key",
    stripe,
    store,
    catalogue,
    log,
    readTeamPeriod: async () => ({ kind: "proved", previousPeriodStart: now - 1000 }),
    // Nobody was asked to confirm: see grants-confirmation.test.ts for the other case.
    readConfirmation: async () => ({ kind: "used_up" }),
  };
  return { deps, state, store, retrieve, log };
}
async function run(type: ShadowEvent["type"], changes: Record<string, unknown> = {}) {
  const fixture = setup(changes);
  const result = await dispatchGrantEvent(event(type), fixture.deps, now * 1000);
  return { ...fixture, result, expiry: fixture.store.grants.get("grant_synthetic")?.expiresAt };
}

describe("lazy policy-driven lineage preflight", () => {
  it.each(["individual", "owner_only_team"])(
    "%s renews even if invoice-list reading is unavailable",
    async (mode) => {
      const fixture = setup(
        mode === "individual"
          ? {}
          : {
              items: {
                data: [
                  { quantity: 2, price: { id: "price_synthetic", product: "prod_synthetic" } },
                ],
              },
            },
      );
      if (mode === "owner_only_team")
        fixture.store.grants.set("grant_synthetic", {
          ...grant(),
          teamBilling: true,
          payerEvidence: "owner",
        });
      const reader = vi.fn(async (): Promise<never> => {
        throw new Error("Invoice list unavailable");
      });
      fixture.deps.readTeamPeriod = reader;
      expect(
        (await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000)).status,
      ).toBe("complete");
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
      expect(reader).not.toHaveBeenCalled();
    },
  );
  it("unknown payer proof on a team row obeys lineage/age and alarms", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", {
      ...grant(),
      teamBilling: true,
      payerEvidence: "unknown",
      expiresAt: now - 2000,
    });
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(result).toMatchObject({
      status: "complete",
      receipt: { outcomes: [{ reason: "team_member_outside_previous_period" }] },
    });
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now - 2000);
    expect(fixture.log).toHaveBeenCalledWith(
      expect.objectContaining({ counts: expect.objectContaining({ payer_evidence_unknown: 1 }) }),
    );
  });
  it("new fresh subjects missing from preflight retry rather than refuse quietly", async () => {
    const fixture = setup();
    fixture.deps.stripe.subscriptions = vi
      .fn()
      .mockResolvedValueOnce([fixture.state.subscription])
      .mockResolvedValue([
        fixture.state.subscription,
        { ...fixture.state.subscription, id: "sub_new_synthetic" },
      ]);
    await expect(
      dispatchGrantEvent(event("customer.deleted"), fixture.deps, now * 1000),
    ).rejects.toThrow("missing from preflight; retry");
    expect(fixture.store.receipts.size).toBe(0);
  });
  it("a newly non-owner row after preflight retries rather than using absent lineage", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "owner" });
    fixture.deps.store = {
      parkingHealth: fixture.store.parkingHealth.bind(fixture.store),
      configurationPending: fixture.store.configurationPending.bind(fixture.store),
      inspectParked: fixture.store.inspectParked.bind(fixture.store),
      unresolvedParkedCount: fixture.store.unresolvedParkedCount.bind(fixture.store),
      process: (id, work, prepare) =>
        fixture.store.process(id, work, async (read) => {
          await prepare?.(read);
          fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
        }),
    };
    await expect(
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
    ).rejects.toThrow("changed after preflight; retry");
    expect(fixture.store.receipts.size).toBe(0);
  });
  it("lineage-cap refusals are explicitly unjudged in replay", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("invoice.paid")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: fixture.store.mapping,
      grants: [...fixture.store.grants.values()],
      rails: [],
      now: now * 1000,
      readTeamPeriod: async () => ({ kind: "refused", reason: "team_period_lineage_limit" }),
    });
    expect(proof.unjudgedGrants).toHaveLength(1);
    expect(proof.unjudgedGrants[0]?.reason).toBe("team_period_lineage_limit");
    expect(proof.explainedDifferences).toBe(0);
  });
  it("independent replay facts reject a deliberately wrong runtime lineage result", async () => {
    const fixture = setup(),
      facts = new ReplayLineageFacts();
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
    facts.record(new URL("https://api.stripe.com/v1/invoices?subscription=sub_synthetic"), {
      has_more: false,
      data: [
        {
          id: "in_previous_synthetic",
          subscription: "sub_synthetic",
          status: "paid",
          paid: true,
          lines: {
            has_more: false,
            data: [
              {
                type: "subscription",
                subscription: "sub_synthetic",
                proration: false,
                period: { start: now - 1000, end: now - 10 },
              },
            ],
          },
        },
      ],
    });
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("invoice.paid")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: fixture.store.mapping,
      grants: [...fixture.store.grants.values()],
      rails: [],
      now: now * 1000,
      lineageFacts: facts,
      readTeamPeriod: async () => ({ kind: "proved", previousPeriodStart: now + 200 }),
    });
    expect(proof.unexplained).toBe(1);
    expect(proof.explainedDifferences).toBe(0);
  });
});

describe("imported grant mirror event table", () => {
  it.each(["invoice.paid", "invoice.payment_succeeded"] as const)(
    "%s extends only from matching current paid evidence",
    async (type) => {
      expect((await run(type)).expiry).toBe(end);
    },
  );
  it("setting cancel-at-period-end catches up a paid renewal without exceeding its period", async () => {
    expect(
      (await run("customer.subscription.updated", { cancel_at_period_end: true })).expiry,
    ).toBe(end);
  });
  it("resuming extends when the new period is paid", async () => {
    expect(
      (await run("customer.subscription.updated", { cancel_at_period_end: false })).expiry,
    ).toBe(end);
    expect(
      (await run("customer.subscription.updated", { current_period_end: now + 50 })).expiry,
    ).toBe(before);
  });
  it("terminal state closes a nullable, previously unbounded grant instead of leaving access forever", async () => {
    const fixture = setup({ status: "canceled" });
    fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: null });
    await dispatchGrantEvent(event("customer.subscription.updated"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now);
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("customer.subscription.updated")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: new Map([["sub_synthetic", ["7"]]]),
      grants: [{ ...grant(), expiresAt: null }],
      rails: [
        {
          sourceId: "7",
          stripeSubscriptionId: "sub_synthetic",
          status: "canceled",
          periodEnd: end,
        },
      ],
      now: now * 1000,
    });
    expect(proof.unexplained).toBe(0);
    expect(proof.differences[0]?.after).toBe(now);
  });
  it("deletion takes the earlier stored or fresh ended boundary, not payload dates", async () => {
    const fixture = setup({ status: "canceled", ended_at: now - 10 });
    const deleted = event("customer.subscription.deleted");
    deleted.data.object["ended_at"] = now + 500;
    await dispatchGrantEvent(deleted, fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now - 10);
  });
  it.each([
    "charge.refunded",
    "charge.dispute.created",
    "charge.dispute.updated",
    "charge.dispute.closed",
    "charge.dispute.funds_withdrawn",
    "charge.dispute.funds_reinstated",
  ] as const)("%s never extends/revokes active state; canceled state ends", async (type) => {
    expect((await run(type)).expiry).toBe(before);
    expect((await run(type, { status: "canceled" })).expiry).toBe(now);
  });
  it("a late failure reconciles recovered active state with eligible current invoice evidence", async () => {
    expect((await run("invoice.payment_failed")).expiry).toBe(end);
    const fixture = setup();
    fixture.state.invoicePaid = false;
    await dispatchGrantEvent(event("invoice.payment_failed"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
  });
  it("payment failure applies the fresh past-due boundary, not the old grant boundary", async () => {
    expect((await run("invoice.payment_failed", { status: "past_due" })).expiry).toBe(end);
    expect(strictPaidThroughRule.evaluate({ status: "past_due", paidThroughAt: before, now })).toBe(
      "paid_through",
    );
    expect(
      strictPaidThroughRule.evaluate({ status: "past_due", paidThroughAt: before, now: before }),
    ).toBe("not_paid_through");
  });
  it.each([
    { status: "active", invoiceStatus: "draft", type: "customer.subscription.updated" },
    { status: "past_due", invoiceStatus: "open", type: "invoice.payment_failed" },
  ] as const)(
    "period roll extends $status from $invoiceStatus and records its evidence",
    async ({ status, invoiceStatus, type }) => {
      const fixture = setup({ status });
      fixture.state.invoicePaid = false;
      fixture.state.invoiceStatus = invoiceStatus;
      fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: now });
      const result = await dispatchGrantEvent(event(type), fixture.deps, now * 1000);
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
      expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
        evidenceKind: "renewal_in_progress",
        invoiceStatus,
      });
    },
  );
  it.each(["void", "uncollectible"])(
    "unapproved %s invoices never extend",
    async (invoiceStatus) => {
      const fixture = setup();
      fixture.state.invoicePaid = false;
      fixture.state.invoiceStatus = invoiceStatus;
      await dispatchGrantEvent(event("customer.subscription.updated"), fixture.deps, now * 1000);
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    },
  );
  it.each(["invoice", "line", "missing"])(
    "renewal evidence refuses %s identity/coverage failures",
    async (failure) => {
      const fixture = setup(failure === "missing" ? { latest_invoice: null } : {});
      fixture.state.invoicePaid = false;
      if (failure === "invoice") fixture.state.invoiceSubscription = "sub_other_synthetic";
      if (failure === "line") fixture.state.lineSubscription = "sub_other_synthetic";
      await dispatchGrantEvent(event("customer.subscription.updated"), fixture.deps, now * 1000);
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    },
  );
  it("an old invoice event uses the current bound renewal, never the event's stale invoice as evidence", async () => {
    const fixture = setup({ latest_invoice: "in_current_synthetic" });
    fixture.state.invoicePaid = false;
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
    expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
      evidenceInvoiceId: "in_current_synthetic",
      evidenceKind: "renewal_in_progress",
      invoiceStatus: "open",
    });
  });
  it.each(["invoice.paid", "invoice.payment_failed", "customer.subscription.updated"] as const)(
    "cancel-at-period-end permits a bound current-period extension for %s",
    async (type) => {
      expect((await run(type, { cancel_at_period_end: true })).expiry).toBe(end);
    },
  );
  it.each([0, 33, 159])(
    "open retries exhausted after %s days never extend an unpaid year",
    async (days) => {
      const expired = now - days * 86400,
        period = now + (365 - days) * 86400;
      const fixture = setup({
        status: "past_due",
        current_period_start: expired,
        current_period_end: period,
      });
      fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: expired });
      fixture.state.invoicePaid = false;
      fixture.state.nextPaymentAttempt = null;
      fixture.state.invoiceEnd = period;
      const result = await dispatchGrantEvent(
        event("invoice.payment_failed"),
        fixture.deps,
        now * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(expired);
      expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
        reason: "renewal_retries_exhausted",
        invoiceStatus: "open",
      });
    },
  );
  it("dunning can extend an open past-due period, then cancellation closes it at now", async () => {
    const fixture = setup({ status: "past_due" });
    fixture.state.invoicePaid = false;
    await dispatchGrantEvent(
      event("invoice.payment_failed", "evt_retry"),
      fixture.deps,
      now * 1000,
    );
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
    fixture.state.subscription = subscription({ status: "canceled" });
    await dispatchGrantEvent(
      event("customer.subscription.deleted", "evt_dunning_end"),
      fixture.deps,
      now * 1000,
    );
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now);
  });
  it.each(["canceled", "paid"])(
    "bounded dunning carries forward, closes on non-terminal exhaustion, then %s",
    async (outcome) => {
      const year = now + 365 * 86400;
      const fixture = setup({ status: "past_due", current_period_end: year });
      fixture.state.invoicePaid = false;
      fixture.state.invoiceEnd = year;
      fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: now + 1800 });
      await dispatchGrantEvent(
        event("invoice.payment_failed", "evt_collecting1"),
        fixture.deps,
        now * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now + 3600 + 86400);
      const later = now + 86400;
      fixture.state.nextPaymentAttempt = later + 3600;
      await dispatchGrantEvent(
        event("invoice.payment_failed", "evt_collecting2"),
        fixture.deps,
        later * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(later + 3600 + 86400);
      const exhaustedAt = later + 86400;
      fixture.state.nextPaymentAttempt = null;
      const ended = await dispatchGrantEvent(
        event("invoice.payment_failed", "evt_exhausted"),
        fixture.deps,
        exhaustedAt * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(exhaustedAt);
      expect(ended.status === "complete" && ended.receipt.outcomes[0]).toMatchObject({
        reason: "renewal_retries_exhausted_end",
        invoiceStatus: "open",
      });
      await dispatchGrantEvent(
        event("customer.subscription.updated", "evt_still_past_due"),
        fixture.deps,
        (exhaustedAt + 100) * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(exhaustedAt);
      fixture.state.subscription = subscription({
        status: outcome === "paid" ? "active" : "canceled",
        current_period_end: year,
      });
      if (outcome === "paid") {
        fixture.state.invoicePaid = true;
        fixture.state.invoiceStatus = "paid";
      }
      await dispatchGrantEvent(
        event(outcome === "paid" ? "invoice.paid" : "customer.subscription.deleted", "evt_final"),
        fixture.deps,
        (exhaustedAt + 200) * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(
        outcome === "paid" ? year : exhaustedAt,
      );
    },
  );
  it("exhaustion closes an already full-year grant and ambiguous/team/NULL rows without a terminal event", async () => {
    const year = now + 365 * 86400;
    const fixture = setup({ status: "past_due", current_period_end: year });
    fixture.state.invoicePaid = false;
    fixture.state.invoiceEnd = year;
    fixture.state.nextPaymentAttempt = null;
    fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: year });
    fixture.store.grants.set("duplicate", {
      ...grant("duplicate"),
      beneficiary: "grant_synthetic",
      expiresAt: year,
    });
    fixture.store.grants.set("org", {
      ...grant("org"),
      organizationGrant: true,
      teamBilling: true,
      expiresAt: null,
    });
    await dispatchGrantEvent(event("invoice.payment_failed"), fixture.deps, now * 1000);
    for (const id of ["grant_synthetic", "duplicate", "org"])
      expect(fixture.store.grants.get(id)?.expiresAt).toBe(now);
  });
  it.each([
    { auto: false, pause: null },
    { auto: true, pause: { behavior: "keep_as_draft" } },
    { auto: false, pause: { behavior: "keep_as_draft" } },
  ])("held/paused draft never grants ($auto)", async ({ auto, pause }) => {
    const fixture = setup({ pause_collection: pause, current_period_end: now + 365 * 86400 });
    fixture.state.invoicePaid = false;
    fixture.state.invoiceStatus = "draft";
    fixture.state.autoAdvance = auto;
    fixture.state.invoiceEnd = now + 365 * 86400;
    const result = await dispatchGrantEvent(
      event("customer.subscription.updated"),
      fixture.deps,
      now * 1000,
    );
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
      reason: "renewal_not_collecting",
    });
  });
  it("auto-advancing unpaused draft is bounded by creation plus three days, not an unpaid year", async () => {
    const fixture = setup({ current_period_end: now + 365 * 86400 });
    fixture.state.invoicePaid = false;
    fixture.state.invoiceStatus = "draft";
    fixture.state.invoiceEnd = now + 365 * 86400;
    fixture.state.invoiceCreated = now - 3600;
    const result = await dispatchGrantEvent(
      event("customer.subscription.updated"),
      fixture.deps,
      now * 1000,
    );
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now - 3600 + 3 * 86400);
    expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
      evidenceKind: "renewal_in_progress",
      extensionLimit: now - 3600 + 3 * 86400,
    });
  });
  it.each(["unpaid", "incomplete_expired", "canceled"])(
    "fresh %s state ends even on old paid event",
    async (status) => {
      expect((await run("invoice.paid", { status })).expiry).toBe(now);
    },
  );
  it.each([false, true])(
    "copy replay verifies exact collection/exhaustion bounds, not generic labels (%s)",
    async (exhausted) => {
      const year = now + 365 * 86400;
      const fixture = setup({ status: "past_due", current_period_end: year });
      fixture.state.invoicePaid = false;
      fixture.state.invoiceEnd = year;
      if (exhausted) fixture.state.nextPaymentAttempt = null;
      const proof = await replayGrantCopy({
        erasureSupportKey: "synthetic_configured_replay_key",
        events: [event("invoice.payment_failed")],
        stripe: fixture.deps.stripe,
        readConfirmation: async () => ({ kind: "used_up" }),
        mapping: new Map([["sub_synthetic", ["7"]]]),
        grants: [{ ...grant(), expiresAt: exhausted ? year : before }],
        rails: [
          {
            sourceId: "7",
            stripeSubscriptionId: "sub_synthetic",
            status: "past_due",
            periodEnd: year,
          },
        ],
        now: now * 1000,
        catalogue,
      });
      expect(proof.unexplained).toBe(0);
      expect(proof.differences[0]).toMatchObject({
        after: exhausted ? now : now + 3600 + 86400,
        reason: exhausted ? "renewal_retries_exhausted_end" : "renewal_collection_window",
      });
    },
  );
  it("team seat delta renews the CB roster and billing grant without member assignment", async () => {
    const fixture = setup({
      items: {
        data: [{ quantity: 3, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    });
    fixture.store.grants.set("org_synthetic", grant("org_synthetic", "7", true));
    const changed = event("customer.subscription.updated");
    changed.data.previous_attributes = { items: { data: [{ quantity: 2 }] } };
    changed.data.object["items"] = { data: [{ quantity: 3 }] };
    const result = await dispatchGrantEvent(changed, fixture.deps, now * 1000);
    expect(fixture.store.grants.get("org_synthetic")?.expiresAt).toBe(end);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
    expect(result.status === "complete" && result.receipt.quantityChangedSubscriptions).toEqual([
      "sub_synthetic",
    ]);
    expect(fixture.store.grants.size).toBe(2);
  });
  it("counts each signed quantity transition even when the fresh provider quantity moved again", async () => {
    const fixture = setup({
      items: {
        data: [{ quantity: 2, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    });
    const changed = event("customer.subscription.updated");
    changed.data.previous_attributes = { items: { data: [{ id: "si_synthetic", quantity: 2 }] } };
    changed.data.object["items"] = { data: [{ id: "si_synthetic", quantity: 3 }] };
    const result = await dispatchGrantEvent(changed, fixture.deps, now * 1000);
    expect(result.status === "complete" && result.receipt.quantityChangedSubscriptions).toEqual([
      "sub_synthetic",
    ]);
    expect(fixture.log).toHaveBeenCalledWith({
      name: "subscription.grants.complete",
      counts: expect.objectContaining({ quantity_changed: 1 }),
    });
    expect((await dispatchGrantEvent(changed, fixture.deps, now * 1000)).status).toBe("duplicate");
    expect(fixture.log).toHaveBeenCalledTimes(1);
    expect(fixture.store.grants.size).toBe(1);
  });
  it("real period reader runs end-to-end before the store transaction work", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
    let inTransaction = false;
    const process = fixture.store.process.bind(fixture.store);
    fixture.store.process = (id, work, prepare) =>
      process(
        id,
        (tx) => {
          inTransaction = true;
          return work(tx);
        },
        prepare,
      );
    const request = vi.fn<typeof fetch>(async () => {
      expect(inTransaction).toBe(false);
      return Response.json({
        has_more: false,
        data: [
          {
            id: "in_prior_synthetic",
            subscription: "sub_synthetic",
            status: "paid",
            paid: true,
            lines: {
              has_more: false,
              data: [
                {
                  type: "subscription",
                  subscription: "sub_synthetic",
                  proration: false,
                  period: { start: now - 1000, end: now - 10 },
                },
              ],
            },
          },
        ],
      });
    });
    fixture.deps.readTeamPeriod = createTeamPeriodReader("synthetic", request);
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
      reason: "paid_extension",
      after: end,
      previousPeriodStart: now - 1000,
    });
    expect(request).toHaveBeenCalledTimes(1);
    await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([
    "reader_absent",
    "start_null",
    "team_period_lineage_missing",
    "team_period_lineage_ambiguous",
    "team_period_lineage_limit",
  ] as const)("handler refuses known non-owner safely for %s", async (mode) => {
    const fixture = setup(mode === "start_null" ? { current_period_start: null } : {});
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
    if (mode === "reader_absent") delete fixture.deps.readTeamPeriod;
    else if (mode !== "start_null")
      fixture.deps.readTeamPeriod = async () => ({ kind: "refused", reason: mode });
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    expect(result.status === "complete" && result.receipt.outcomes[0]?.reason).toBe(
      mode.startsWith("team_") ? mode : "team_period_lineage_missing",
    );
  });
  it("handler applies the non-owner cutoff while the payer remains protected", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", {
      ...grant(),
      expiresAt: now - 1001,
      payerEvidence: "not-owner",
    });
    fixture.store.grants.set("payer_synthetic", {
      ...grant("payer_synthetic"),
      expiresAt: now - 1001,
      payerEvidence: "owner",
    });
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now - 1001);
    expect(fixture.store.grants.get("payer_synthetic")?.expiresAt).toBe(end);
    expect(result.status === "complete" && result.receipt.outcomes[0]?.reason).toBe(
      "team_member_outside_previous_period",
    );
  });
  it("catch-up passes the configured lineage dependency through to the handler", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", { ...grant(), payerEvidence: "not-owner" });
    const reader = vi.fn(async () => ({
      kind: "proved" as const,
      previousPeriodStart: now - 1000,
    }));
    fixture.deps.readTeamPeriod = reader;
    fixture.deps.stripe.events = async function* () {
      yield event("invoice.paid");
    };
    const result = await catchUpGrantEvents({
      mode: "apply",
      approved: true,
      configure: () => fixture.deps,
      stripe: fixture.deps.stripe,
      from: now - 1,
      to: now + 1,
      now: now * 1000,
    });
    expect(result.complete).toBe(1);
    expect(reader).toHaveBeenCalledWith("sub_synthetic", now - 10);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
  });
  it.each([
    { previous: 2, next: 3, changed: 1 },
    { previous: 2, next: 2, changed: 0 },
  ])(
    "counts legacy previous quantity against current item quantity ($next)",
    async ({ previous, next, changed }) => {
      const fixture = setup();
      const update = event("customer.subscription.updated");
      update.data.previous_attributes = { quantity: previous };
      update.data.object["items"] = { data: [{ quantity: next }] };
      const result = await dispatchGrantEvent(update, fixture.deps, now * 1000);
      expect(
        result.status === "complete" && result.receipt.quantityChangedSubscriptions?.length,
      ).toBe(changed);
    },
  );
  it("quantity reduced to one keeps the existing CB roster and team metadata", async () => {
    const fixture = setup();
    fixture.store.grants.set("grant_synthetic", { ...grant(), teamBilling: true });
    await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")).toMatchObject({
      expiresAt: end,
      teamBilling: true,
    });
    expect(fixture.store.grants.size).toBe(1);
  });
  it.each([{ expiresAt: before }, { expiresAt: null }])(
    "terminal zero-seat grants close, including an unbounded row",
    async ({ expiresAt }) => {
      const fixture = setup({
        status: "canceled",
        items: {
          data: [{ quantity: 0, price: { id: "price_synthetic", product: "prod_synthetic" } }],
        },
      });
      fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt });
      const result = await dispatchGrantEvent(
        event("customer.subscription.updated"),
        fixture.deps,
        now * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now);
      expect(result.status === "complete" && result.receipt.terminalZeroSeatSubscriptions).toEqual([
        "sub_synthetic",
      ]);
      expect(fixture.log).toHaveBeenCalledWith({
        name: "subscription.grants.complete",
        counts: expect.objectContaining({ terminal_zero_seats: 1 }),
      });
    },
  );
  it("zero quantity retains existing CB members under the Rails access rule", async () => {
    const fixture = await run("invoice.paid", {
      items: {
        data: [{ quantity: 0, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    });
    expect(fixture.expiry).toBe(end);
    expect(fixture.log).toHaveBeenCalledWith({
      name: "subscription.grants.complete",
      counts: expect.objectContaining({ paid_extension: 1 }),
    });
  });
  it("no grant is counted, never created", async () => {
    const fixture = setup();
    fixture.store.grants.clear();
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.size).toBe(0);
    expect(result.status === "complete" && result.receipt.outcomes[0]?.reason).toBe(
      "no_grant_found",
    );
  });
  it("customer deletion ends every mapped subscription", async () => {
    const fixture = setup();
    fixture.deps.stripe.subscriptions = async () => [
      subscription(),
      subscription({ id: "sub_second" }),
    ];
    const store = new MemoryGrantStore(
      new Map([
        ["sub_synthetic", ["7"]],
        ["sub_second", ["8"]],
      ]),
      [grant(), grant("second", "8")],
    );
    await dispatchGrantEvent(event("customer.deleted"), { ...fixture.deps, store }, now * 1000);
    expect([...store.grants.values()].map((row) => row.expiresAt)).toEqual([now, now]);
  });
  it("unknown catalogue and conflicting tenant are counted skips", async () => {
    const fixture = setup();
    fixture.deps.catalogue = { prices: [], products: [] };
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(result.status === "complete" && result.receipt.skippedSubscriptions).toBe(1);
    const other = setup();
    other.state.customerMetadata = { site: "other.invalid" };
    const conflict = await dispatchGrantEvent(event("invoice.paid"), other.deps, now * 1000);
    expect(conflict.status === "complete" && conflict.receipt.tenantMetadataConflicts).toBe(1);
  });
});

describe("offline proof and map preparation", () => {
  it("replays actual dispatcher against a copy, compares Rails/Stripe and converges in reverse", async () => {
    const fixture = setup();
    const original = grant();
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("invoice.paid"), event("invoice.payment_succeeded", "evt_second")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: new Map([["sub_synthetic", ["7"]]]),
      grants: [original],
      rails: [
        { sourceId: "7", stripeSubscriptionId: "sub_synthetic", status: "active", periodEnd: end },
      ],
      now: now * 1000,
    });
    expect(proof).toMatchObject({
      events: 2,
      receipts: 2,
      duplicates: 2,
      reverseOrderConverged: true,
      agreements: 1,
      unexplained: 0,
    });
    expect(original.expiresAt).toBe(before);
  });
  it("already-expired matching cancellations count as agreements, not invented date differences", async () => {
    const expired = now - 100;
    const fixture = setup({ status: "canceled", ended_at: expired, current_period_end: expired });
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("customer.subscription.deleted")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: new Map([["sub_synthetic", ["7"]]]),
      grants: [{ ...grant(), expiresAt: expired }],
      rails: [
        {
          sourceId: "7",
          stripeSubscriptionId: "sub_synthetic",
          status: "canceled",
          periodEnd: expired,
        },
      ],
      now: now * 1000,
    });
    expect(proof.agreements).toBe(1);
    expect(proof.differences).toEqual([]);
    expect(proof.unexplained).toBe(0);
  });
  it.each([false, true])(
    "replay uses the actual terminal delivery clock, not an invented deletion event (%s)",
    async (deletedDelivery) => {
      const fixture = setup({ status: "canceled", ended_at: now - 100 });
      const delivery = event(deletedDelivery ? "customer.subscription.deleted" : "invoice.paid");
      fixture.store.grants.set("grant_synthetic", { ...grant(), expiresAt: end });
      await dispatchGrantEvent(delivery, fixture.deps, now * 1000);
      const runtimeDate = fixture.store.grants.get("grant_synthetic")?.expiresAt;
      const proof = await replayGrantCopy({
        erasureSupportKey: "synthetic_configured_replay_key",
        events: [delivery],
        stripe: fixture.deps.stripe,
        catalogue,
        mapping: new Map([["sub_synthetic", ["7"]]]),
        grants: [{ ...grant(), expiresAt: end }],
        rails: [
          {
            sourceId: "7",
            stripeSubscriptionId: "sub_synthetic",
            status: "canceled",
            periodEnd: end,
          },
        ],
        now: now * 1000,
      });
      expect(proof.unexplained).toBe(0);
      expect(proof.grantReadbacks[0]?.after).toBe(runtimeDate);
      expect(proof.differences[0]).toMatchObject({
        after: deletedDelivery ? now - 100 : now,
        reason: "terminal_status_ends_access_not_paid_period",
      });
    },
  );
  it("replay reads the real billing period at zero quantity instead of losing it through a seat schema", async () => {
    const fixture = setup({
      items: {
        data: [{ quantity: 0, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    });
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("invoice.paid")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: new Map([["sub_synthetic", ["7"]]]),
      grants: [{ ...grant(), expiresAt: end }],
      rails: [
        { sourceId: "7", stripeSubscriptionId: "sub_synthetic", status: "active", periodEnd: end },
      ],
      now: now * 1000,
    });
    expect(proof.unexplained).toBe(0);
    expect(proof.agreements).toBe(1);
    expect(proof.grantReadbacks[0]?.stripePeriodEnd).toBe(end);
  });
  it("zero seats without a CB member roster remain unjudged, never called agreements", async () => {
    const fixture = setup({
      items: {
        data: [{ quantity: 0, price: { id: "price_synthetic", product: "prod_synthetic" } }],
      },
    });
    const proof = await replayGrantCopy({
      erasureSupportKey: "synthetic_configured_replay_key",
      events: [event("invoice.paid")],
      stripe: fixture.deps.stripe,
      catalogue,
      mapping: new Map([["sub_synthetic", ["7"]]]),
      grants: [{ ...grant("org_synthetic", "7", true), expiresAt: end }],
      rails: [
        { sourceId: "7", stripeSubscriptionId: "sub_synthetic", status: "active", periodEnd: end },
      ],
      now: now * 1000,
    });
    expect(proof.agreements).toBe(0);
    expect(proof.unjudgedGrants[0]?.reason).toBe("zero_seat_policy_unknown");
    expect(proof.unexplained).toBe(0);
  });
  it("map dry planning counts manual/unmapped and ambiguous identities, never picks a winner", () => {
    const plan = planGrantMapping(
      ["7", "7", "8", "9", "10"],
      [
        { sourceId: "7", stripeSubscriptionId: "sub_synthetic" },
        { sourceId: "8", stripeSubscriptionId: "sub_duplicate" },
        { sourceId: "9", stripeSubscriptionId: "sub_duplicate" },
        { sourceId: "10", stripeSubscriptionId: null },
      ],
    );
    expect(plan.counts).toEqual({ rows: 5, sources: 4, mapped: 1, duplicates: 2, unmapped: 1 });
    expect([...plan.mapping]).toEqual([["sub_synthetic", ["7"]]]);
  });
  it("recorded event reader permits only the validated exact GET and verifies returned id", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json(event("invoice.paid")));
    await readRecordedStripeEvent("evt_synthetic", "synthetic_read_key", request);
    expect(request.mock.calls[0]?.[0]).toBe("https://api.stripe.com/v1/events/evt_synthetic");
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { "Stripe-Version": "2024-06-20" },
    });
    await expect(readRecordedStripeEvent("../customers", "synthetic", request)).rejects.toThrow();
    await expect(readRecordedStripeEvent("evt_other", "synthetic", request)).rejects.toThrow(
      "identity mismatch",
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("claims, fresh state and refusals", () => {
  it("duplicate/concurrent deliveries commit one receipt and log once", async () => {
    const fixture = setup();
    const results = await Promise.all([
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
    ]);
    expect(results.map((r) => r.status).toSorted()).toEqual(["complete", "duplicate"]);
    expect(fixture.store.receipts.size).toBe(1);
    expect(fixture.log).toHaveBeenCalledOnce();
  });
  it("a failed read rolls back claim and permits retry", async () => {
    const fixture = setup();
    fixture.retrieve.mockRejectedValueOnce(new Error("synthetic failure"));
    await expect(
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
    ).rejects.toThrow();
    expect(fixture.store.receipts.size).toBe(0);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    await expect(
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
    ).resolves.toMatchObject({ status: "complete" });
  });
  it("fresh state after locks beats a paid read made before waiting", async () => {
    const fixture = setup();
    const process = fixture.store.process.bind(fixture.store);
    fixture.store.process = (id, work, prepare) =>
      process(
        id,
        (tx) =>
          work({
            ...tx,
            lockGrants: async (ids) => {
              const locked = await tx.lockGrants(ids);
              fixture.state.subscription = subscription({ status: "canceled" });
              return locked;
            },
          }),
        prepare,
      );
    await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now);
  });
  it("older payment after deletion never restores or extends canceled state", async () => {
    const fixture = setup({ status: "canceled" });
    await dispatchGrantEvent(
      event("customer.subscription.deleted", "evt_new"),
      fixture.deps,
      now * 1000,
    );
    const old = event("invoice.paid", "evt_old");
    old.created = now - 100;
    await dispatchGrantEvent(old, fixture.deps, (now + 1) * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(now);
  });
  it.each([false, true])("refuses missing or stale paid evidence (%s)", async (paid) => {
    const fixture = setup();
    fixture.state.invoicePaid = paid;
    fixture.state.invoiceEnd = now + 50;
    await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
  });
  it.each([false, true])(
    "approved pause credit is bounded and not cash, including cancel-at-end=%s",
    async (cancelAtEnd) => {
      const fixture = setup({ cancel_at_period_end: cancelAtEnd });
      fixture.state.invoicePaid = false;
      fixture.state.voidInvoice = true;
      fixture.deps.pauseWaivers = createPauseWaiverPolicy({
        version: 1,
        waivers: [
          {
            invoiceSha256: syntheticHash("in_synthetic"),
            subscriptionSha256: syntheticHash("sub_synthetic"),
            periodEnd: end,
          },
        ],
      });
      const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
      expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
        reason: "pause_void_extension",
        evidenceKind: "approved_pause_void",
        evidenceInvoiceId: "in_synthetic",
      });
      expect(fixture.log).toHaveBeenCalledWith({
        name: "subscription.grants.complete",
        counts: expect.objectContaining({ pause_void_extension: 1 }),
      });
    },
  );
  it.each([
    { index: 47, duration: 365 * 86400 },
    { index: 48, duration: 30 * 86400 },
  ])(
    "each additional approved entry extends exactly its single reviewed period ($index)",
    async ({ index, duration }) => {
      const period = now + duration;
      const fixture = setup({ current_period_end: period });
      fixture.state.invoicePaid = false;
      fixture.state.voidInvoice = true;
      fixture.state.invoiceEnd = period;
      fixture.deps.pauseWaivers = createPauseWaiverPolicy({
        version: 1,
        waivers: Array.from({ length: 49 }, (_, position) => ({
          invoiceSha256: syntheticHash(
            position === index ? "in_synthetic" : `in_other_synthetic_${position}`,
          ),
          subscriptionSha256: syntheticHash(
            position === index ? "sub_synthetic" : `sub_other_synthetic_${position}`,
          ),
          periodEnd: period,
        })),
      });
      const result = await dispatchGrantEvent(
        event("customer.subscription.updated"),
        fixture.deps,
        now * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(period);
      expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
        reason: "pause_void_extension",
        evidenceKind: "approved_pause_void",
        after: period,
      });
      fixture.state.subscription.current_period_end = period + duration;
      fixture.state.invoiceEnd = period + duration;
      await dispatchGrantEvent(
        event("invoice.paid", `evt_next_synthetic_${index}`),
        fixture.deps,
        now * 1000,
      );
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(period);
    },
  );
  it.each([
    { approvedInvoice: "in_other_synthetic", period: end },
    { approvedInvoice: "in_synthetic", period: end - 1 },
  ])(
    "other voids or later periods still refuse under a waiver policy",
    async ({ approvedInvoice, period }) => {
      const fixture = setup();
      fixture.state.invoicePaid = false;
      fixture.state.voidInvoice = true;
      fixture.deps.pauseWaivers = createPauseWaiverPolicy({
        version: 1,
        waivers: [
          {
            invoiceSha256: syntheticHash(approvedInvoice),
            subscriptionSha256: syntheticHash("sub_synthetic"),
            periodEnd: period,
          },
        ],
      });
      await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
      expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    },
  );
  it("known void invoices produce an exact unpaid refusal, not a parse failure", async () => {
    const fixture = setup();
    const original = fixture.retrieve.getMockImplementation();
    fixture.retrieve.mockImplementation((resource, id) =>
      resource === "invoices"
        ? Promise.resolve({
            id: "in_synthetic",
            paid: false,
            status: "void",
            subscription: "sub_synthetic",
            lines: { data: [] },
          })
        : Promise.resolve(original?.(resource, id)),
    );
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(result.status === "complete" && result.receipt.outcomes[0]).toMatchObject({
      reason: "paid_evidence_missing",
      evidenceReason: "invoice_not_paid",
      invoiceStatus: "void",
    });
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
  });
  it("unknown paid-invoice shape rolls back instead of permanently claiming a refused renewal", async () => {
    const fixture = setup();
    const original = fixture.retrieve.getMockImplementation();
    fixture.retrieve.mockImplementation((resource, id) =>
      resource === "invoices"
        ? Promise.resolve({ id: "in_synthetic", paid: "unknown" })
        : Promise.resolve(original?.(resource, id)),
    );
    await expect(
      dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000),
    ).rejects.toThrow();
    expect(fixture.store.receipts.size).toBe(0);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
  });
  it("CB-owned events never enter imported grant writes", async () => {
    const fixture = setup();
    fixture.state.customerMetadata = {
      egghead_owner: "cb",
      egghead_owner_timeline: "cb@0",
      egghead_owner_generation: "1",
    };
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(result.status === "complete" && result.receipt.ownershipSkips).toBe(1);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
  });
  it.each([{ sources: [] }, { sources: ["7", "8"] }])(
    "missing/ambiguous mapping refuses rather than guessing",
    async ({ sources }) => {
      const fixture = setup();
      const store = new MemoryGrantStore(new Map([["sub_synthetic", sources]]), [grant()]);
      const result = await dispatchGrantEvent(
        event("invoice.paid"),
        { ...fixture.deps, store },
        now * 1000,
      );
      expect(result.status === "complete" && result.receipt.outcomes[0]?.reason).toBe(
        sources.length ? "map_ambiguous" : "map_missing",
      );
      expect(store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    },
  );
  it("duplicates under one source refuse while another source for that beneficiary is untouched", async () => {
    const fixture = setup();
    fixture.store.grants.set("duplicate", {
      ...grant("duplicate"),
      beneficiary: "grant_synthetic",
    });
    fixture.store.grants.set("other_source", {
      ...grant("other_source", "8"),
      beneficiary: "grant_synthetic",
    });
    const result = await dispatchGrantEvent(event("invoice.paid"), fixture.deps, now * 1000);
    expect(
      result.status === "complete" &&
        result.receipt.outcomes.every((row) => row.reason === "grant_ambiguous"),
    ).toBe(true);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(before);
    expect(fixture.store.grants.get("duplicate")?.expiresAt).toBe(before);
    expect(fixture.store.grants.get("other_source")?.expiresAt).toBe(before);
    expect(fixture.store.grants.size).toBe(3);
  });
  it.each(["canceled", "unpaid", "incomplete_expired"])(
    "terminal %s closes every live ambiguous/team row, never a deleted row",
    async (status) => {
      const fixture = setup({ status });
      fixture.store.grants.set("duplicate", {
        ...grant("duplicate"),
        beneficiary: "grant_synthetic",
      });
      fixture.store.grants.set("org", {
        ...grant("org"),
        organizationGrant: true,
        teamBilling: true,
      });
      fixture.store.grants.set("deleted", { ...grant("deleted"), deleted: true });
      await dispatchGrantEvent(event("customer.subscription.updated"), fixture.deps, now * 1000);
      for (const id of ["grant_synthetic", "duplicate", "org"])
        expect(fixture.store.grants.get(id)?.expiresAt).toBe(now);
      expect(fixture.store.grants.get("deleted")?.expiresAt).toBe(before);
    },
  );
  it("default off and invalid signatures allocate no clients", async () => {
    expect(grantWriterEnabled({})).toBe(false);
    expect(grantWriterEnabled({ EGGHEAD_GRANT_WRITER_ENABLED: "true" })).toBe(false);
    const configure = vi.fn(() => setup().deps);
    expect(
      (await handleGrantRequest(emptyRequest(), undefined, configure, now * 1000, false)).status,
    ).toBe(503);
    expect(
      (await handleGrantRequest(emptyRequest(), "synthetic", configure, now * 1000, true)).status,
    ).toBe(400);
    expect(configure).not.toHaveBeenCalled();
  });
  it("signed HTTP delivery uses the same signature verifier as shadow", async () => {
    const fixture = setup();
    const body = JSON.stringify(event("invoice.paid"));
    const secret = "synthetic";
    const signature = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
    const request = new Request("https://synthetic.invalid", {
      method: "POST",
      body,
      headers: { "stripe-signature": `t=${now},v1=${signature}` },
    });
    expect(
      (await handleGrantRequest(request, secret, () => fixture.deps, now * 1000, true)).status,
    ).toBe(200);
    expect(fixture.store.grants.get("grant_synthetic")?.expiresAt).toBe(end);
  });
});
