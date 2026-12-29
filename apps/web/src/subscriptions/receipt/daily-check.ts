import { z } from "zod";
import { reportSubscriptionAlert, reportSubscriptionReceipt } from "../alerts";
import { mapInOrder } from "../grants/in-order";
import { invoiceSchema, planReceipt, type ReceiptDeps, type StepRun } from "./handler";
import type { ReceiptJournalState } from "./journal";
import { oldPlanReceiptSender, RECEIPT_SIGNAL } from "./old-plans";

/** A first invoice can wait half an hour for its owner, and a failed step is tried again. */
const SETTLED_AFTER = 2 * 3600;
/** Each payment is looked at on two days, so one missed run loses nothing. Two hours more
 * than two days: when the clocks change, a day has 25 hours. */
const LOOK_BACK = 50 * 3600;
/** Invoices per step, so a step that fails starts again with these only. */
const PER_STEP = 50;
/** More than this doesn't fit in a line somebody reads. The rest gets lines of its own. */
const PER_LINE = 40;

const eventSchema = z.object({
  id: z.string().min(1),
  type: z.literal(RECEIPT_SIGNAL),
  created: z.number().int(),
  // Only whose it is. The rest is read from Stripe again.
  data: z.object({
    object: invoiceSchema.pick({ id: true, customer: true, subscription: true, parent: true }),
  }),
});
const stripeId = z.string().regex(/^(in|evt)_\w+$/);
const eventId = z.object({ id: stripeId });
const eventInvoice = z.object({ data: z.object({ object: z.object({ id: stripeId }) }) });

const paymentSchema = z.object({
  eventId: z.string(),
  created: z.number(),
  customerId: z.string().nullable(),
  subscriptionId: z.string().nullable(),
});
const listSchema = z.object({
  from: z.number(),
  to: z.number(),
  /** An invoice can have more than one event. Null: an event nobody can read. */
  invoices: z.array(
    z.object({ invoiceId: z.string(), payments: z.array(paymentSchema.nullable()) }),
  ),
});
const foundSchema = z.array(z.object({ invoiceId: z.string(), reason: z.string() }));
type PaidInvoice = z.infer<typeof listSchema>["invoices"][number];
type Found = z.infer<typeof foundSchema>[number];

export type ReceiptCheckDeps = Pick<ReceiptDeps, "invoice" | "subscription" | "catalogue"> & {
  payments(from: number, to: number): AsyncIterable<unknown>;
  /** Whose the customer was when the event was created: the webhook's own question. Unknown
   * for a deleted customer whose owner nobody wrote down. */
  owner(event: {
    id: string;
    created: number;
    customerId: string;
  }): Promise<"rails" | "cb" | "unknown">;
  state(invoiceId: string): Promise<ReceiptJournalState | null>;
  env?: Record<string, string | undefined>;
};
export type ReceiptCheckSteps = {
  run: StepRun;
  sleep(): Promise<unknown>;
  /** Opened inside a step and closed after it. */
  open(): Promise<ReceiptCheckDeps & { close(): Promise<void> }>;
};
export type ReceiptCheck = {
  from: number;
  to: number;
  payments: number;
  sent: number;
  missing: Found[];
};

const FINE = new Set(["sent", "erased"]);

/** Which paid invoices should have had our receipt and didn't get one? One step lists the
 * payments, the others look at some of them each. What couldn't be read gets a second look
 * a little later, and counts as missing after that. */
export async function checkReceipts(
  steps: ReceiptCheckSteps,
  scheduledAt: number,
): Promise<ReceiptCheck> {
  const step = (name: string, work: (deps: ReceiptCheckDeps) => Promise<unknown>) =>
    steps.run(name, async () => {
      const deps = await steps.open();
      try {
        return await work(deps);
      } finally {
        await deps.close();
      }
    });
  const look = async (name: string, invoices: readonly PaidInvoice[]) => {
    const parts = Array.from({ length: Math.ceil(invoices.length / PER_STEP) }, (_part, index) => ({
      name: `${name} ${index + 1}`,
      invoices: invoices.slice(index * PER_STEP, (index + 1) * PER_STEP),
    }));
    const found = await mapInOrder(parts, async (part) =>
      foundSchema.parse(await step(part.name, (deps) => checkInvoices(deps, part.invoices))),
    );
    return found.flat();
  };
  const { from, to, invoices } = listSchema.parse(
    await step("list payments", (deps) => listPayments(deps, scheduledAt)),
  );
  const first = await look("check receipts", invoices);
  const unread = new Set(
    first.filter(({ reason }) => reason === "unread").map(({ invoiceId }) => invoiceId),
  );
  if (unread.size > 0) await steps.sleep();
  const again = await look(
    "look again",
    invoices.filter(({ invoiceId }) => unread.has(invoiceId)),
  );
  const found = [...first.filter(({ invoiceId }) => !unread.has(invoiceId)), ...again];
  const missing = found.filter(({ reason }) => !FINE.has(reason));
  return { from, to, payments: invoices.length, sent: found.length - missing.length, missing };
}

/** Ids and times only, so they are safe to keep as a step's result. */
async function listPayments(deps: ReceiptCheckDeps, scheduledAt: number) {
  const to = scheduledAt - SETTLED_AFTER;
  const from = to - LOOK_BACK;
  const invoices = new Map<string, PaidInvoice>();
  for await (const raw of deps.payments(from, to)) {
    const event = eventSchema.safeParse(raw);
    const invoiceId = event.success ? event.data.data.object.id : idToName(raw);
    const invoice = invoices.get(invoiceId) ?? { invoiceId, payments: [] };
    invoice.payments.push(event.success ? paymentOf(event.data) : null);
    invoices.set(invoiceId, invoice);
  }
  return { from, to, invoices: [...invoices.values()] };
}

function paymentOf({ id, created, data }: z.infer<typeof eventSchema>) {
  const { customer, subscription, parent } = data.object;
  return {
    eventId: id,
    created,
    customerId: customer,
    subscriptionId: subscription ?? parent?.subscription_details?.subscription ?? null,
  };
}

/** What to call an event nobody can read: its invoice, or itself. */
function idToName(raw: unknown) {
  const invoice = eventInvoice.safeParse(raw);
  if (invoice.success) return invoice.data.data.object.id;
  const event = eventId.safeParse(raw);
  return event.success ? event.data.id : "no-id";
}

/** Our own row answers first. Only without a finished one is Stripe asked whether that
 * receipt was ours at all, by the rules of the webhook and the job. */
async function checkInvoices(deps: ReceiptCheckDeps, invoices: readonly PaidInvoice[]) {
  const found = await mapInOrder(invoices, async ({ invoiceId, payments }) => {
    let state: ReceiptJournalState | null;
    try {
      state = await deps.state(invoiceId);
    } catch {
      return { invoiceId, reason: "unread" };
    }
    if (state !== null && FINE.has(state)) return { invoiceId, reason: state };
    const answers = new Set(
      await mapInOrder(payments, (payment) => whoseReceipt(deps, invoiceId, payment)),
    );
    if (answers.has("ours")) return { invoiceId, reason: state ?? "no-row" };
    if (answers.has("unread")) return { invoiceId, reason: state ?? "unread" };
    if (answers.has("owner-unknown")) return { invoiceId, reason: state ?? "owner-unknown" };
    return null;
  });
  return found.filter((row) => row !== null);
}

async function whoseReceipt(
  deps: ReceiptCheckDeps,
  invoiceId: string,
  payment: PaidInvoice["payments"][number],
): Promise<"ours" | "not-ours" | "owner-unknown" | "unread"> {
  if (payment === null) return "unread";
  const { created, customerId, subscriptionId } = payment;
  // An invoice without a plan is never ours: Rails sends for it, or another site does.
  if (subscriptionId === null || customerId === null) return "not-ours";
  try {
    const owner = await deps.owner({ id: payment.eventId, created, customerId });
    const expected = owner === "cb" || oldPlanReceiptSender(created, deps.env) === "web";
    if (owner === "rails" && !expected) return "not-ours";
    const planned = await planReceipt(deps, { invoiceId, subscriptionId, customerId });
    // The job stays quiet about these for good reason: no money, by hand, another site.
    if (planned.kind === "skip" && !planned.alert) return "not-ours";
    return expected ? "ours" : "owner-unknown";
  } catch {
    return "unread";
  }
}

/** Ids only. Every missing one is named, in as many lines as that takes. */
export function reportReceiptCheck({ missing, from, to, ...counts }: ReceiptCheck) {
  const detail = {
    from: new Date(from * 1000).toISOString(),
    to: new Date(to * 1000).toISOString(),
    ...counts,
    missing: missing.length,
  };
  if (missing.length === 0) return reportSubscriptionReceipt("receipt-check", detail);
  const lines = Math.ceil(missing.length / PER_LINE);
  for (let line = 0; line < lines; line += 1) {
    const named = missing.slice(line * PER_LINE, (line + 1) * PER_LINE);
    reportSubscriptionAlert("receipt-missing", {
      ...detail,
      line: `${line + 1}/${lines}`,
      invoices: named.map(({ invoiceId, reason }) => `${invoiceId}:${reason}`).join(" "),
    });
  }
}
