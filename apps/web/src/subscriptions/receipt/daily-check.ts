import { z } from "zod";
import { reportSubscriptionAlert, reportSubscriptionReceipt } from "../alerts";
import { mapInOrder } from "../grants/in-order";
import { invoiceSchema, planReceipt, type ReceiptDeps } from "./handler";
import type { ReceiptJournalState } from "./journal";
import { oldPlanReceiptSender, RECEIPT_SIGNAL } from "./old-plans";

/** A first invoice can wait half an hour for its owner, and a failed step is tried again. */
const SETTLED_AFTER = 2 * 3600;
/** Each payment is looked at on two days, so one missed run loses nothing. */
const LOOK_BACK = 2 * 24 * 3600;
/** More than this doesn't fit in a line somebody reads. The count is always whole. */
const NAMED = 40;

const eventSchema = z.object({
  id: z.string().min(1),
  type: z.literal(RECEIPT_SIGNAL),
  created: z.number().int(),
  // Only whose it is. One odd invoice of another site must not stop the check.
  data: z.object({
    object: invoiceSchema.pick({ id: true, customer: true, subscription: true, parent: true }),
  }),
});

export type ReceiptCheckDeps = Pick<ReceiptDeps, "invoice" | "subscription" | "catalogue"> & {
  payments(from: number, to: number): AsyncIterable<unknown>;
  /** Whose the customer was when the event was created: the webhook's own question. */
  owner(event: { id: string; created: number; customerId: string }): Promise<"rails" | "cb">;
  state(invoiceId: string): Promise<ReceiptJournalState | null>;
  env?: Record<string, string | undefined>;
};
type Missing = { invoiceId: string; reason: string };
export type ReceiptCheck = {
  from: number;
  to: number;
  payments: number;
  sent: number;
  missing: Missing[];
};

/** Which paid invoices should have had our receipt and didn't get one? Our own row answers
 * first. Only without a finished one is Stripe asked whether that receipt was ours at all,
 * by the rules of the webhook and the job. What can't be read counts as missing. */
export async function checkReceipts(
  deps: ReceiptCheckDeps,
  scheduledAt: number,
): Promise<ReceiptCheck> {
  const to = scheduledAt - SETTLED_AFTER;
  const from = to - LOOK_BACK;
  const payments = new Map<string, z.infer<typeof eventSchema>>();
  for await (const raw of deps.payments(from, to)) {
    const event = eventSchema.parse(raw);
    payments.set(event.data.object.id, event);
  }
  const reasons = await mapInOrder([...payments], async ([invoiceId, event]) => {
    const state = await deps.state(invoiceId);
    if (state === "sent" || state === "erased") return { invoiceId, reason: state };
    try {
      if (!(await ours(deps, event))) return null;
    } catch {
      return { invoiceId, reason: state ?? "unread" };
    }
    return { invoiceId, reason: state ?? "no-row" };
  });
  const found = reasons.filter((row) => row !== null);
  const missing = found.filter(({ reason }) => reason !== "sent" && reason !== "erased");
  return { from, to, payments: payments.size, sent: found.length - missing.length, missing };
}

async function ours(deps: ReceiptCheckDeps, { id, created, data }: z.infer<typeof eventSchema>) {
  const { customer, subscription, parent, id: invoiceId } = data.object;
  const subscriptionId = subscription ?? parent?.subscription_details?.subscription ?? null;
  // An invoice without a plan is never ours: Rails sends for it, or another site does.
  if (subscriptionId === null || customer === null) return false;
  const owner = await deps.owner({ id, created, customerId: customer });
  if (owner !== "cb" && oldPlanReceiptSender(created, deps.env) !== "web") return false;
  const planned = await planReceipt(deps, { invoiceId, subscriptionId, customerId: customer });
  // The job stays quiet about these for good reason: no money, by hand, another site.
  return planned.kind === "receipt" || planned.alert;
}

/** Ids only. One alarm for all of them, however many there are. */
export function reportReceiptCheck({ missing, from, to, ...counts }: ReceiptCheck) {
  const detail = {
    from: new Date(from * 1000).toISOString(),
    to: new Date(to * 1000).toISOString(),
    ...counts,
    missing: missing.length,
  };
  if (missing.length === 0) return reportSubscriptionReceipt("receipt-check", detail);
  const named = missing.slice(0, NAMED).map(({ invoiceId, reason }) => `${invoiceId}:${reason}`);
  return reportSubscriptionAlert("receipt-missing", { ...detail, invoices: named.join(" ") });
}
