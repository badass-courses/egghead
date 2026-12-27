import { z } from "zod";
import type { ShadowEvent } from "../shadow/projection";

/** Stripe can end a plan and take its payment in the same moment. */
const GRACE_SECONDS = 60;

const paidInvoice = z.object({
  amount_paid: z.number().int().positive(),
  /** Marked paid by hand: no money went through Stripe. */
  paid_out_of_band: z.literal(false).nullish(),
  status_transitions: z.object({ paid_at: z.number().int().positive().nullish() }).nullish(),
});

/**
 * The page of an open invoice still takes money after Stripe has ended the plan, and
 * the plan stays cancelled. `endedAt` is the plan's fresh end, or null while it runs.
 * The time of the payment counts, not the delivery's, so a late event stays quiet.
 */
export function paidAfterEnd(event: ShadowEvent, endedAt: number | null) {
  if (event.type !== "invoice.paid" || endedAt === null) return false;
  const invoice = paidInvoice.safeParse(event.data.object);
  if (!invoice.success) return false;
  // Stripe creates this event when the invoice is paid.
  const paidAt = invoice.data.status_transitions?.paid_at ?? event.created;
  return paidAt > endedAt + GRACE_SECONDS;
}
