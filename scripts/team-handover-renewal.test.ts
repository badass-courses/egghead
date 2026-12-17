// Chunk 4c: the renewal judge, pure.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CB_FROM_START,
  readOwnerMarker,
  ownerMarkerMetadata,
  type OwnerMarker,
} from "../apps/web/src/subscriptions/ownership/marker";
import { judgeRenewal, type RenewalInput } from "./team-handover-renewal";

const DAY = 24 * 60 * 60;
const ADOPTED_AT = 1_800_000_000;
const SUB = "sub_team";
const PERIOD_END = ADOPTED_AT + 40 * DAY;

/** CB's marker at generation 1: Rails until the flip, CB after. */
const cbMarker = (generation = 1, flipAt = ADOPTED_AT - 60): OwnerMarker =>
  readOwnerMarker(
    ownerMarkerMetadata(
      [
        { owner: "rails", since: 0 },
        { owner: "cb", since: flipAt },
      ],
      generation,
    ),
  );

const cycleInvoice = (overrides: Record<string, unknown> = {}, start = ADOPTED_AT + 10 * DAY) => ({
  id: "in_renewal",
  status: "paid",
  billing_reason: "subscription_cycle",
  subscription: SUB,
  // The invoice's own period is the one before; only the line's is the new one.
  period_start: ADOPTED_AT - 20 * DAY,
  period_end: start,
  lines: {
    has_more: false,
    data: [{ type: "subscription", subscription: SUB, period: { start, end: PERIOD_END } }],
  },
  ...overrides,
});

const input = (overrides: Partial<RenewalInput> = {}): RenewalInput => ({
  subscriptionId: SUB,
  adoptedAt: ADOPTED_AT,
  generation: 1,
  invoices: [cycleInvoice()],
  rowPeriodEnd: PERIOD_END,
  stripePeriodEnd: PERIOD_END,
  marker: cbMarker(),
  markerReadAt: ADOPTED_AT + 11 * DAY,
  ...overrides,
});

await test("renewal: a paid cycle invoice after adoption, the row on Stripe's period, CB's marker", () => {
  assert.deepEqual(judgeRenewal(input()), {
    ok: true,
    invoiceId: "in_renewal",
    invoicePeriodStart: ADOPTED_AT + 10 * DAY,
    rowPeriodEnd: PERIOD_END,
    stripePeriodEnd: PERIOD_END,
  });
  // Two renewals: the first one after adoption.
  const two = judgeRenewal(
    input({
      invoices: [
        cycleInvoice({ id: "in_second" }, ADOPTED_AT + 40 * DAY),
        cycleInvoice({ id: "in_first" }, ADOPTED_AT + 10 * DAY),
      ],
    }),
  );
  assert.equal(two.ok && two.invoiceId, "in_first");
});

await test("renewal: only a paid subscription_cycle invoice for this subscription, starting after adoption", () => {
  const reasons = (invoices: readonly unknown[]) => {
    const judged = judgeRenewal(input({ invoices }));
    return judged.ok ? [] : judged.reasons;
  };
  assert.deepEqual(reasons([]), ["renewal-not-paid"]);
  assert.deepEqual(reasons([cycleInvoice({}, ADOPTED_AT - DAY)]), ["renewal-not-paid"]);
  assert.deepEqual(reasons([cycleInvoice({}, ADOPTED_AT)]), ["renewal-not-paid"], "at, not after");
  assert.deepEqual(reasons([cycleInvoice({ status: "open" })]), ["renewal-not-paid"]);
  assert.deepEqual(reasons([cycleInvoice({ billing_reason: "subscription_update" })]), [
    "renewal-not-paid",
  ]);
  assert.deepEqual(reasons([cycleInvoice({ subscription: "sub_other" })]), ["renewal-not-paid"]);
  // The invoice's own period after adoption doesn't count: the line's does.
  assert.deepEqual(
    reasons([
      cycleInvoice({
        period_start: ADOPTED_AT + DAY,
        lines: { has_more: false, data: [] },
      }),
    ]),
    ["renewal-not-paid"],
  );
  // An expanded subscription reference reads the same.
  assert.deepEqual(
    reasons([cycleInvoice({ subscription: { id: SUB, object: "subscription" } })]),
    [],
  );
});

await test("renewal: an invoice it can't read, or lines it didn't see, is unreadable, never no renewal", () => {
  const reasons = (invoices: readonly unknown[]) => {
    const judged = judgeRenewal(input({ invoices }));
    return judged.ok ? [] : judged.reasons;
  };
  assert.deepEqual(reasons([{ id: "in_1" }]), ["invoice-unreadable"]);
  assert.deepEqual(reasons([cycleInvoice({ lines: { has_more: true, data: [] } })]), [
    "invoice-unreadable",
  ]);
});

await test("renewal: the row must carry Stripe's period end, and both must read", () => {
  const reasons = (overrides: Partial<RenewalInput>) => {
    const judged = judgeRenewal(input(overrides));
    return judged.ok ? [] : judged.reasons;
  };
  assert.deepEqual(reasons({ rowPeriodEnd: PERIOD_END - DAY }), ["row-period-mismatch"]);
  assert.deepEqual(reasons({ rowPeriodEnd: null }), ["row-period-unreadable"]);
  assert.deepEqual(reasons({ stripePeriodEnd: null }), ["stripe-period-unreadable"]);
});

await test("renewal: the live marker is still CB's, at the adopted generation", () => {
  const reasons = (marker: OwnerMarker) => {
    const judged = judgeRenewal(input({ marker }));
    return judged.ok ? [] : judged.reasons;
  };
  assert.deepEqual(reasons(cbMarker(2)), ["marker-generation-moved"]);
  assert.deepEqual(reasons(readOwnerMarker({})), ["marker-not-explicit"]);
  // Handed back: Rails owns it again from a later flip.
  const handedBack = readOwnerMarker(
    ownerMarkerMetadata(
      [
        { owner: "rails", since: 0 },
        { owner: "cb", since: ADOPTED_AT - 60 },
        { owner: "rails", since: ADOPTED_AT + DAY },
      ],
      1,
    ),
  );
  assert.deepEqual(reasons(handedBack), ["marker-not-cb"]);
  // CB from the start is still CB's.
  assert.deepEqual(reasons(readOwnerMarker(ownerMarkerMetadata(CB_FROM_START, 1))), []);
});
