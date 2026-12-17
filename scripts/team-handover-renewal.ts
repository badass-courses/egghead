// Team seats S5 runner, chunk 4c: confirm an adopted team's first renewal under
// CourseBuilder, read-only. `--next` waits on canary 1's (s5-runner-scoping.svx
// §3; Piston, 3n4twg4agslw2).
//
// The renewal is confirmed when all of these hold:
//   - Stripe has a paid `subscription_cycle` invoice for the team's
//     subscription whose subscription line period starts after adoption. For a
//     cycle invoice the invoice's own period is the one before; the line's is
//     the new one (API version 2024-06-20: `type: "subscription"` lines);
//   - CourseBuilder's row carries Stripe's current period end, so the renewal
//     reached the row that grants access;
//   - the live marker is still CourseBuilder's, at the generation the adoption
//     left live, so nothing has flipped since.
// Anything unreadable is a reason, never a pass. Reasons are value-free codes.
import { z } from "zod";
import {
  finalOwner,
  ownerAt,
  type OwnerMarker,
} from "../apps/web/src/subscriptions/ownership/marker";

const invoiceId = z.string().regex(/^in_[A-Za-z0-9_]+$/);
const reference = z.union([z.string(), z.object({ id: z.string() }).passthrough()]);
const invoiceSchema = z
  .object({
    id: invoiceId,
    status: z.string().nullable(),
    billing_reason: z.string().nullable(),
    subscription: reference.nullable().optional(),
    lines: z.object({
      has_more: z.boolean(),
      data: z.array(
        z
          .object({
            type: z.string(),
            subscription: reference.nullable().optional(),
            period: z.object({ start: z.number().int(), end: z.number().int() }),
          })
          .passthrough(),
      ),
    }),
  })
  .passthrough();

const idOf = (value: z.infer<typeof reference> | null | undefined) =>
  typeof value === "string" ? value : (value?.id ?? null);

export type RenewalInput = {
  readonly subscriptionId: string;
  /** When adoption committed (CourseBuilder's clock), epoch seconds. */
  readonly adoptedAt: number;
  /** The generation the adoption left live. */
  readonly generation: number;
  /** Stripe's invoices for the subscription created since adoption, raw. */
  readonly invoices: readonly unknown[];
  /** The row's `membershipState.currentPeriodEnd`; null when unreadable. */
  readonly rowPeriodEnd: number | null;
  /** Stripe's `current_period_end` for the subscription; null when unreadable. */
  readonly stripePeriodEnd: number | null;
  readonly marker: OwnerMarker;
  /** Stripe's time for the marker read, epoch seconds. */
  readonly markerReadAt: number;
};

export type RenewalJudgement =
  | {
      readonly ok: true;
      readonly invoiceId: string;
      readonly invoicePeriodStart: number;
      readonly rowPeriodEnd: number;
      readonly stripePeriodEnd: number;
    }
  | { readonly ok: false; readonly reasons: readonly string[] };

type Renewal = { readonly invoiceId: string; readonly periodStart: number };

/** The first paid cycle invoice whose subscription line starts after adoption. */
function firstRenewal(input: RenewalInput): Renewal | "unreadable" | null {
  const found: Renewal[] = [];
  for (const raw of input.invoices) {
    const invoice = invoiceSchema.safeParse(raw);
    if (!invoice.success) return "unreadable";
    const { data } = invoice;
    if (
      data.status !== "paid" ||
      data.billing_reason !== "subscription_cycle" ||
      idOf(data.subscription) !== input.subscriptionId
    )
      continue;
    const starts = data.lines.data
      .filter(
        (line) => line.type === "subscription" && idOf(line.subscription) === input.subscriptionId,
      )
      .map((line) => line.period.start);
    // A line we didn't see could be the renewal: unreadable, never "none".
    if (starts.length === 0 && data.lines.has_more) return "unreadable";
    const start = starts.length > 0 ? Math.max(...starts) : null;
    if (start !== null && start > input.adoptedAt)
      found.push({ invoiceId: data.id, periodStart: start });
  }
  return found.toSorted((a, b) => a.periodStart - b.periodStart)[0] ?? null;
}

/** Judge one adopted team's renewal. Value-free reasons; empty only on a pass. */
export function judgeRenewal(input: RenewalInput): RenewalJudgement {
  const reasons: string[] = [];
  const renewal = firstRenewal(input);
  if (renewal === "unreadable") reasons.push("invoice-unreadable");
  else if (renewal === null) reasons.push("renewal-not-paid");
  const { rowPeriodEnd, stripePeriodEnd, marker } = input;
  if (rowPeriodEnd === null) reasons.push("row-period-unreadable");
  if (stripePeriodEnd === null) reasons.push("stripe-period-unreadable");
  if (rowPeriodEnd !== null && stripePeriodEnd !== null && rowPeriodEnd !== stripePeriodEnd)
    reasons.push("row-period-mismatch");
  if (marker.source !== "explicit") reasons.push("marker-not-explicit");
  else {
    if (marker.generation !== input.generation) reasons.push("marker-generation-moved");
    if (
      ownerAt(marker.timeline, input.markerReadAt) !== "cb" ||
      finalOwner(marker.timeline) !== "cb"
    )
      reasons.push("marker-not-cb");
    if (marker.mirrorMismatch) reasons.push("marker-mirror-mismatch");
  }
  if (
    reasons.length > 0 ||
    renewal === null ||
    renewal === "unreadable" ||
    rowPeriodEnd === null ||
    stripePeriodEnd === null
  )
    return { ok: false, reasons };
  return {
    ok: true,
    invoiceId: renewal.invoiceId,
    invoicePeriodStart: renewal.periodStart,
    rowPeriodEnd,
    stripePeriodEnd,
  };
}
