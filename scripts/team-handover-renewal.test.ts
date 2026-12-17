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

const cycleInvoice = (
  overrides: Record<string, unknown> = {},
  start = ADOPTED_AT + 10 * DAY,
  end = PERIOD_END,
) => ({
  id: "in_renewal",
  status: "paid",
  billing_reason: "subscription_cycle",
  subscription: SUB,
  // The invoice's own period is the one before; only the line's is the new one.
  period_start: ADOPTED_AT - 20 * DAY,
  period_end: start,
  lines: {
    has_more: false,
    data: [{ type: "subscription", subscription: SUB, period: { start, end } }],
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
  // Two renewals: the latest, so the judgement holds a cycle on (chunk 3 r2 item 3).
  const NEXT_END = PERIOD_END + 30 * DAY;
  const invoices = [
    cycleInvoice({ id: "in_second" }, PERIOD_END, NEXT_END),
    cycleInvoice({ id: "in_first" }, ADOPTED_AT + 10 * DAY),
  ];
  const two = judgeRenewal(input({ invoices, rowPeriodEnd: NEXT_END, stripePeriodEnd: NEXT_END }));
  assert.equal(two.ok && two.invoiceId, "in_second");
  // The second is paid but hasn't reached the row or Stripe's period yet.
  const lagging = judgeRenewal(input({ invoices }));
  assert.deepEqual(lagging.ok ? [] : lagging.reasons, ["renewal-not-applied"]);
});

await test("renewal: the row and Stripe sit at the renewed period's end, not merely each other (4c r1 B3)", () => {
  const start = ADOPTED_AT + 10 * DAY;
  // Both still at the line's start: paid, but the renewal never reached them.
  const stale = judgeRenewal(input({ rowPeriodEnd: start, stripePeriodEnd: start }));
  assert.deepEqual(stale.ok ? [] : stale.reasons, ["renewal-not-applied"]);
  // Stripe renewed, the row didn't.
  const row = judgeRenewal(input({ rowPeriodEnd: start }));
  assert.deepEqual(row.ok ? [] : row.reasons, ["row-period-mismatch", "renewal-not-applied"]);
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
  // A visible match on a partial list never passes (4c r1 B1).
  const partial = cycleInvoice();
  assert.deepEqual(reasons([{ ...partial, lines: { ...partial.lines, has_more: true } }]), [
    "invoice-unreadable",
  ]);
  // A paid cycle invoice with no subscription is unreadable, missing or null (B2).
  const { subscription: _dropped, ...noSubscription } = cycleInvoice();
  assert.deepEqual(reasons([noSubscription]), ["invoice-unreadable"]);
  assert.deepEqual(reasons([cycleInvoice({ subscription: null })]), ["invoice-unreadable"]);
  // Not a paid cycle invoice: it can't be a renewal, so it isn't read for one.
  assert.deepEqual(
    reasons([cycleInvoice({ subscription: null, status: "open" }), cycleInvoice()]),
    [],
  );
});

await test("renewal: the row must carry Stripe's period end, and both must read", () => {
  const reasons = (overrides: Partial<RenewalInput>) => {
    const judged = judgeRenewal(input(overrides));
    return judged.ok ? [] : judged.reasons;
  };
  assert.deepEqual(reasons({ rowPeriodEnd: PERIOD_END - DAY }), [
    "row-period-mismatch",
    "renewal-not-applied",
  ]);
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
