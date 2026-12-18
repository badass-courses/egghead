import { z } from "zod";
import {
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  reportSubscriptionSkip,
} from "../alerts";
import { routedEventSchema } from "../ownership-seam";
import type { RenewalRecipient } from "../renewal/recipient";
import type { TerminalState } from "../renewal/journal";
import { isEggheadSubscription, type TenantCatalogue } from "../shadow/tenant";
import type { ReceiptFacts } from "./email";
import type { ReceiptJournal } from "./journal";

// Rails: RecordTransactionWorker records each paid invoice's transaction and then
// StripeMailer.stripe_customer_receipt mails the account owner, skipping CB-owned
// events. CourseBuilder sends that receipt for the events it owns, once per invoice.

export const RECEIPT_SIGNAL = "invoice.payment_succeeded";
/** A first invoice can land before checkout writes the owner's row. */
export const RECEIPT_RECIPIENT_WAITS = 6;

export type ReceiptEvent = {
  data: {
    stripeEvent: { id: string; data: { object: { id: string; customer?: unknown } } };
    routing?: unknown;
    signal?: { type: string; objectId?: string };
  };
};
export type ReceiptSend = (
  recipient: RenewalRecipient,
  facts: ReceiptFacts,
  subscriptionCreated: number,
) => Promise<{ status: Exclude<TerminalState, "ambiguous"> }>;
/** Database ports, opened inside one step and closed after it. Nothing they return
 * (an email address included) is ever a memoized step result. */
export type ReceiptPorts = {
  journal: ReceiptJournal;
  recipient(subscriptionId: string, customerId: string): Promise<RenewalRecipient | null>;
  send: ReceiptSend;
  close(): Promise<void>;
};
export type ReceiptDeps = {
  writesAllowed(): boolean;
  enabled(): boolean;
  invoice(id: string): Promise<unknown>;
  subscription(id: string): Promise<unknown>;
  open(): Promise<ReceiptPorts>;
  sleep(attempt: number): Promise<unknown>;
  catalogue?: TenantCatalogue;
};
export type StepRun = (name: string, work: () => Promise<unknown>) => Promise<unknown>;

const idOf = z
  .union([z.string().min(1), z.object({ id: z.string().min(1) })])
  .nullable()
  .optional()
  .transform((value) => (value == null ? null : typeof value === "string" ? value : value.id));
const invoiceSchema = z.object({
  id: z.string().min(1),
  status: z.string().nullable(),
  amount_paid: z.number().int(),
  currency: z.string(),
  customer: idOf,
  // API 2024-06-20 (the pinned reader) and newer payloads.
  subscription: idOf,
  parent: z
    .object({ subscription_details: z.object({ subscription: idOf }).nullable().optional() })
    .nullable()
    .optional(),
  billing_reason: z.string().nullable().optional(),
  status_transitions: z.object({ paid_at: z.number().int().positive().nullable() }),
});
const subscriptionSchema = z.object({
  id: z.string().min(1),
  customer: idOf,
  created: z.number().int().positive(),
  metadata: z.record(z.string(), z.string()).default({}),
  items: z.object({
    data: z
      .array(z.object({ price: z.object({ recurring: z.object({ interval: z.string() }) }) }))
      .min(1),
  }),
});

type Planned = {
  kind: "receipt";
  facts: ReceiptFacts;
  invoiceId: string;
  subscriptionId: string;
  customerId: string;
  subscriptionCreated: number;
};
type Skipped = { kind: "skip"; reason: string; alert: boolean };
const plannedSchema = z.union([
  z.object({
    kind: z.literal("receipt"),
    facts: z.object({
      amountPaid: z.number().int(),
      paidAt: z.number().int(),
      first: z.boolean(),
      interval: z.string(),
    }),
    invoiceId: z.string(),
    subscriptionId: z.string(),
    customerId: z.string(),
    subscriptionCreated: z.number().int(),
  }),
  z.object({ kind: z.literal("skip"), reason: z.string(), alert: z.boolean() }),
]);

const skip = (reason: string, alert = true): Skipped => ({ kind: "skip", reason, alert });

/** Fresh Stripe reads, reduced to id-and-number facts that are safe to memoize. */
export async function planReceipt(
  deps: Pick<ReceiptDeps, "invoice" | "subscription" | "catalogue">,
  input: { invoiceId: string; subscriptionId: string; customerId: string | null },
): Promise<Planned | Skipped> {
  const invoice = invoiceSchema.safeParse(await deps.invoice(input.invoiceId));
  if (!invoice.success || invoice.data.id !== input.invoiceId)
    return skip("receipt-invoice-unreadable");
  const paid = invoice.data;
  const subscriptionId =
    paid.subscription ?? paid.parent?.subscription_details?.subscription ?? null;
  if (subscriptionId !== input.subscriptionId || paid.customer === null)
    return skip("receipt-invoice-mismatch");
  if (input.customerId !== null && paid.customer !== input.customerId)
    return skip("receipt-invoice-mismatch");
  if (paid.status !== "paid" || paid.status_transitions.paid_at === null)
    return skip("receipt-invoice-unpaid");
  // Rails mails per recorded charge; a zero-amount invoice has none.
  if (paid.amount_paid <= 0) return skip("receipt-zero-amount", false);
  if (paid.currency !== "usd") return skip("receipt-currency-unsupported");
  const raw = await deps.subscription(subscriptionId);
  const subscription = subscriptionSchema.safeParse(raw);
  if (
    !subscription.success ||
    subscription.data.id !== subscriptionId ||
    subscription.data.customer !== paid.customer
  )
    return skip("receipt-subscription-mismatch");
  if (!isEggheadSubscription(raw, subscription.data.metadata, deps.catalogue))
    return skip("receipt-not-egghead", false);
  const intervals = new Set(
    subscription.data.items.data.map((item) => item.price.recurring.interval),
  );
  const [interval] = intervals;
  if (intervals.size !== 1 || interval === undefined) return skip("receipt-mixed-interval");
  return {
    kind: "receipt",
    facts: {
      amountPaid: paid.amount_paid,
      paidAt: paid.status_transitions.paid_at,
      first: paid.billing_reason === "subscription_create",
      interval,
    },
    invoiceId: paid.id,
    subscriptionId,
    customerId: paid.customer,
    subscriptionCreated: subscription.data.created,
  };
}

export type ReceiptOutcome = TerminalState | "duplicate" | "stuck-claimed" | "owner-missing";
const outcomeSchema = z.enum([
  "sent",
  "erased",
  "disabled",
  "rejected",
  "provider-error",
  "ambiguous",
  "duplicate",
  "stuck-claimed",
  "owner-missing",
]);

function existingOutcome(state: string): ReceiptOutcome {
  return state === "claimed" ? "stuck-claimed" : "duplicate";
}

/** One step: re-read the owner, claim the invoice, mail once, record the outcome. */
export async function attemptReceipt(
  ports: ReceiptPorts,
  planned: Planned,
): Promise<ReceiptOutcome> {
  const recipient = await ports.recipient(planned.subscriptionId, planned.customerId);
  if (!recipient) return "owner-missing";
  if (!(await ports.journal.claim(planned.invoiceId))) {
    const state = await ports.journal.state(planned.invoiceId);
    return state === null ? "duplicate" : existingOutcome(state);
  }
  let outcome: TerminalState;
  try {
    outcome = (await ports.send(recipient, planned.facts, planned.subscriptionCreated)).status;
  } catch {
    // Any network failure may have accepted mail. Never mail this invoice again.
    outcome = "ambiguous";
  }
  try {
    await ports.journal.complete(planned.invoiceId, outcome);
  } catch {
    // A claimed row left behind is also an operator-visible ambiguous outcome.
    outcome = "ambiguous";
  }
  return outcome;
}

async function withPorts<T>(
  deps: Pick<ReceiptDeps, "open">,
  work: (ports: ReceiptPorts) => Promise<T>,
) {
  const ports = await deps.open();
  try {
    return await work(ports);
  } finally {
    await ports.close();
  }
}

/** Memoized owner checks with durable sleeps between them; true once the owner resolves. */
async function ownerReady(
  run: StepRun,
  deps: Pick<ReceiptDeps, "open" | "sleep">,
  planned: Planned,
  attempt: number,
): Promise<boolean> {
  const ready = z
    .boolean()
    .parse(
      await run(`receipt owner ${attempt}`, () =>
        withPorts(
          deps,
          async (ports) =>
            (await ports.recipient(planned.subscriptionId, planned.customerId)) !== null,
        ),
      ),
    );
  if (ready) return true;
  if (!planned.facts.first || attempt >= RECEIPT_RECIPIENT_WAITS) return false;
  await deps.sleep(attempt);
  return ownerReady(run, deps, planned, attempt + 1);
}

export async function handleReceiptEvent(event: ReceiptEvent, run: StepRun, deps: ReceiptDeps) {
  const stripeEvent = event.data.stripeEvent;
  const invoiceId = event.data.signal?.objectId;
  const detail = {
    stripeEventId: stripeEvent.id,
    stripeInvoiceId: invoiceId,
    stripeSubscriptionId: stripeEvent.data.object.id,
  };
  if (event.data.signal?.type !== RECEIPT_SIGNAL || !invoiceId)
    return { status: "skipped", reason: "not-a-paid-invoice" } as const;
  if (!deps.writesAllowed()) {
    reportSubscriptionSkip("writes-blocked", detail);
    return { status: "skipped", reason: "writes-blocked" } as const;
  }
  // Ownership was decided at receipt, for this event's own time. Never for Rails.
  const routing = routedEventSchema.safeParse(event.data.routing);
  if (!routing.success) {
    reportSubscriptionAlert("receipt-routing-missing", detail);
    return { status: "skipped", reason: "routing-missing" } as const;
  }
  if (routing.data.stamp.owner !== "cb") {
    reportSubscriptionSkip("not-owner", { ...detail, owner: routing.data.stamp.owner });
    return { status: "not-owner" } as const;
  }
  if (!deps.enabled()) {
    reportSubscriptionReceipt("receipt-disabled", detail);
    return { status: "skipped", reason: "disabled" } as const;
  }
  const planned = plannedSchema.parse(
    await run("load paid invoice", () =>
      planReceipt(deps, {
        invoiceId,
        subscriptionId: stripeEvent.data.object.id,
        customerId: routing.data.stripeCustomerId,
      }),
    ),
  );
  if (planned.kind === "skip") {
    if (planned.alert) reportSubscriptionAlert(planned.reason, detail);
    else reportSubscriptionReceipt(planned.reason, detail);
    return { status: "skipped", reason: planned.reason } as const;
  }
  const ids = { ...detail, stripeCustomerId: planned.customerId };
  // The owner's row may still be in flight for a first invoice; renewals never wait.
  if (!(await ownerReady(run, deps, planned, 0))) {
    reportSubscriptionAlert("receipt-owner-missing", ids);
    return { status: "skipped", reason: "owner-missing" } as const;
  }
  const outcome = outcomeSchema.parse(
    await run("send receipt", () => withPorts(deps, (ports) => attemptReceipt(ports, planned))),
  );
  if (outcome === "sent") reportSubscriptionReceipt("subscription.receipt_sent", ids);
  else if (["disabled", "erased", "duplicate"].includes(outcome))
    reportSubscriptionReceipt(`receipt-${outcome}`, ids);
  else reportSubscriptionAlert(`receipt-${outcome}`, ids);
  return { status: outcome } as const;
}
