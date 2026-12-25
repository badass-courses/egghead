// When a held order may be closed after a refund. No I/O here:
// close-refunded-order-read.ts reads the facts, close-refunded-order.ts acts.
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";

/** Every reason this script stops. Codes only: safe to print and to log. */
export type CloseRefusal =
  /** The request, plan or approval isn't usable, or isn't the approved one. */
  | "INPUT_INVALID"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  | "WRONG_DATABASE"
  | "KEY_MISMATCH"
  | "NOT_CONNECTED"
  | "APPROVAL_REQUIRED"
  | "SECOND_PERSON_REQUIRED"
  | "DELIVERIES_UNCONFIRMED"
  /** The record. */
  | "RECORD_NOT_FOUND"
  | "NOT_A_HELD_ORDER"
  | "STILL_HELD"
  | "RESERVATION_CHANGED"
  /** Stripe. Any one of these keeps the order held. */
  | "STRIPE_READ_INCOMPLETE"
  | "SESSION_NOT_THIS_ORDERS"
  | "SESSION_OPEN"
  | "SESSION_UNCLEAR"
  | "SESSION_TOO_RECENT"
  | "SUBSCRIPTION_NOT_ENDED"
  | "INVOICE_NOT_SETTLED"
  | "PAYMENT_UNCLEAR"
  | "PAYMENT_DISPUTED"
  | "REFUND_PENDING"
  | "REFUND_INCOMPLETE"
  | "NOTHING_REFUNDED"
  | "TRY_AGAIN";

export class CloseRefused extends Error {
  readonly codes: readonly CloseRefusal[];
  constructor(codes: readonly CloseRefusal[]) {
    super(`close_refunded_order_refused: ${codes.join(",")}`);
    this.name = "CloseRefused";
    this.codes = codes;
  }
}
export function refuseClose(...codes: CloseRefusal[]): never {
  throw new CloseRefused(codes);
}

/** A person's short staff code, as the audit table stores it. */
export const staffCode = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const requestSchema = z.strictObject({
  version: z.literal(1),
  email: z.string().min(3).max(255),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  preparedBy: staffCode,
});
export type CloseRequest = z.infer<typeof requestSchema>;

/**
 * What closing does. An individual's record is deleted with its link, so the
 * address starts clean. A team order is kept as `pay_expired`, which already
 * lets the next attempt begin, with an audit row.
 */
const ACTIONS = new Map<string, "delete" | "expire">([
  ["parked", "delete"],
  ["opening", "delete"],
  ["session_open", "delete"],
  ["paid_pending", "expire"],
  ["pay_parked", "expire"],
  ["pay_open", "expire"],
]);
export const closeAction = (state: string) => ACTIONS.get(state) ?? null;

const recordSchema = z.strictObject({
  intentId: z.string(),
  state: z.string(),
  attempt: z.number().int(),
  /** The payment pin's own id, for a team order. */
  attemptId: z.string().nullable(),
  sessionId: z.string().nullable(),
  /** Seconds since 1970, like Stripe's times. */
  sessionExpiresAt: z.number().nullable(),
  createdAt: z.number(),
  userId: z.string().nullable(),
});
export type HeldRecord = z.infer<typeof recordSchema>;

export type SessionFact = {
  readonly id: string;
  readonly status: string | null;
  readonly paymentStatus: string;
  readonly expiresAt: number;
  readonly metadata: Readonly<Record<string, string>>;
  readonly subscription: string | null;
  readonly invoice: string | null;
};
export type SubscriptionFact = {
  readonly id: string;
  readonly status: string;
  readonly created: number;
  readonly metadata: Readonly<Record<string, string>>;
};
export type InvoiceFact = {
  readonly id: string;
  readonly status: string | null;
  /** When the money was taken. One can be made long before it's collected. */
  readonly paidAt: number | null;
  readonly subscription: string | null;
  readonly amountPaid: number;
  readonly currency: string;
  /** Null when it was paid some other way than by one card charge. */
  readonly charge: string | null;
};
/** What a paid invoice of this order took, and what has gone back. */
export type PaymentFact = {
  readonly invoice: string;
  readonly charged: number | null;
  readonly disputed: boolean;
  readonly refunds: readonly {
    readonly id: string;
    readonly status: string | null;
    readonly amount: number;
    readonly currency: string;
  }[];
};
export type BillingFacts = {
  readonly sessions: readonly SessionFact[];
  readonly subscriptions: readonly SubscriptionFact[];
  readonly invoices: readonly InvoiceFact[];
};

type OrderIds = Pick<HeldRecord, "intentId" | "attemptId" | "userId">;
/** The stamps this order's sessions and plans carry. Any one of them is enough. */
export function stampsOf({ intentId, attemptId, userId }: OrderIds) {
  const attempt = attemptId === null ? [] : [["egghead_checkout_id", attemptId] as const];
  return userId === null ? [["signup_intent_id", intentId] as const, ...attempt] : attempt;
}
export const isThisOrders = (record: OrderIds, metadata: Readonly<Record<string, string>>) =>
  stampsOf(record).some(([name, value]) => metadata[name] === value);

/** Stripe itself says this session led to this payment. */
const tookPayment = (session: SessionFact, invoice: InvoiceFact) =>
  session.invoice === invoice.id ||
  (session.subscription !== null && session.subscription === invoice.subscription);

export const whenPaid = ({ paidAt }: InvoiceFact) =>
  paidAt === null ? null : new Date(paidAt * 1000).toISOString();
const asideReason = z.enum(["older_plan", "older_invoice"]);
/**
 * Every paid invoice of this buyer, in two lists. `owed` must be refunded: this
 * order's, and every one paid since our record was made, whatever checkout or
 * older plan it is for. Only one paid before that is set aside, for the approver
 * to look at.
 */
export function sortPayments(record: HeldRecord, facts: BillingFacts) {
  const sessions = facts.sessions.filter((session) => isThisOrders(record, session.metadata));
  const plans = new Map(facts.subscriptions.map((plan) => [plan.id, plan]));
  const older = (invoice: InvoiceFact): z.infer<typeof asideReason> | null => {
    if (invoice.paidAt === null || invoice.paidAt >= record.createdAt) return null;
    if (sessions.some((session) => tookPayment(session, invoice))) return null;
    if (invoice.subscription === null) return "older_invoice";
    const plan = plans.get(invoice.subscription);
    return !plan || isThisOrders(record, plan.metadata) ? null : "older_plan";
  };
  const owed: InvoiceFact[] = [];
  const setAside: ClosePlan["setAside"] = [];
  for (const invoice of facts.invoices) {
    if (invoice.status !== "paid" || invoice.amountPaid <= 0) continue;
    const reason = older(invoice);
    const { id, amountPaid: amount, currency } = invoice;
    if (reason === null) owed.push(invoice);
    else setAside.push({ id, amount, currency, paidAt: whenPaid(invoice), reason });
  }
  return { owed, setAside: setAside.toSorted(byId) };
}

/** What has really gone back: a refund that can still fail isn't money returned. */
export const returnedOf = (payment: PaymentFact | undefined) =>
  (payment?.refunds ?? [])
    .filter((refund) => refund.status === "succeeded")
    .reduce((total, refund) => total + refund.amount, 0);

/** The clock margin the daily session release also uses. */
const SESSION_MARGIN_SECONDS = 5 * 60;
const ENDED = new Set(["canceled", "incomplete_expired"]);
const SETTLED = new Set(["paid", "void"]);
const REFUND_UNDER_WAY = new Set(["pending", "requires_action"]);

/** Everything wrong at once, so nobody has to run it again to find the next. */
export function judgeClose(
  record: HeldRecord,
  facts: BillingFacts,
  payments: readonly PaymentFact[],
  now: number,
): CloseRefusal[] {
  const refusals = new Set<CloseRefusal>();
  if (closeAction(record.state) === null) refusals.add("NOT_A_HELD_ORDER");

  const sessions = facts.sessions.filter((session) => isThisOrders(record, session.metadata));
  const recorded = sessions.find((session) => session.id === record.sessionId);
  if (record.sessionId !== null && !recorded) refusals.add("SESSION_NOT_THIS_ORDERS");
  // Any of this buyer's, whichever checkout it is for: they could still pay it.
  if (facts.sessions.some((session) => session.status === "open")) refusals.add("SESSION_OPEN");
  for (const session of sessions)
    if (
      session.status !== "open" &&
      session.status !== "expired" &&
      !(session.status === "complete" && session.paymentStatus === "paid")
    )
      refusals.add("SESSION_UNCLEAR");
  // Until then a create that is still under way could add a session.
  const sessionOver = record.sessionExpiresAt ?? recorded?.expiresAt;
  if (sessionOver === undefined || sessionOver + SESSION_MARGIN_SECONDS >= now)
    refusals.add("SESSION_TOO_RECENT");

  if (facts.subscriptions.some((plan) => !ENDED.has(plan.status)))
    refusals.add("SUBSCRIPTION_NOT_ENDED");
  if (facts.invoices.some((invoice) => !SETTLED.has(invoice.status ?? "")))
    refusals.add("INVOICE_NOT_SETTLED");

  const { owed } = sortPayments(record, facts);
  const paid = sessions.filter((session) => owed.some((row) => tookPayment(session, row)));
  // A finished session has a payment. Not seeing it means a list missed one.
  if (sessions.some((session) => session.status === "complete" && !paid.includes(session)))
    refusals.add("PAYMENT_UNCLEAR");
  // Nor can one of their other sessions have taken money that no invoice shows,
  // unless it closed before our record was made.
  const unseen = facts.sessions.filter(
    (session) =>
      session.paymentStatus === "paid" &&
      session.expiresAt >= record.createdAt &&
      !facts.invoices.some((invoice) => tookPayment(session, invoice)),
  );
  if (unseen.length > 0) refusals.add("PAYMENT_UNCLEAR");
  for (const invoice of owed) {
    const payment = payments.find((row) => row.invoice === invoice.id);
    if (!payment || payment.charged !== invoice.amountPaid) {
      refusals.add("PAYMENT_UNCLEAR");
      continue;
    }
    if (payment.disputed) refusals.add("PAYMENT_DISPUTED");
    if (returnedOf(payment) === invoice.amountPaid) continue;
    refusals.add(
      payment.refunds.some((refund) => REFUND_UNDER_WAY.has(refund.status ?? ""))
        ? "REFUND_PENDING"
        : "REFUND_INCOMPLETE",
    );
  }
  // A held order was paid, by one of its own sessions. Another purchase's refund
  // never stands in for that, so the two are only ever tied by Stripe's ids. An
  // expired session counts: its invoice can still be paid afterwards.
  if (paid.length === 0) refusals.add("NOTHING_REFUNDED");
  return [...refusals];
}

export const PLAN_FORMAT = "egghead-close-refunded-order/v1";
/** An approval is for the facts someone just read, so it doesn't keep. */
export const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const hmac = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.strictObject({ id: z.string(), status: z.string() });
export const planSchema = z.strictObject({
  format: z.literal(PLAN_FORMAT),
  createdAt: z.iso.datetime(),
  target: hmac,
  live: z.boolean(),
  identityHmac: hmac,
  supportReference: z.string(),
  preparedBy: z.string(),
  action: z.enum(["delete", "expire"]),
  record: recordSchema,
  sessions: z.array(status),
  subscriptions: z.array(status),
  /** Invoices paid before this order, for the approver to look at. */
  setAside: z.array(
    z.strictObject({
      id: z.string(),
      amount: z.number(),
      currency: z.string(),
      paidAt: z.string().nullable(),
      reason: asideReason,
    }),
  ),
  refunds: z.array(
    z.strictObject({
      id: z.string(),
      invoice: z.string(),
      amount: z.number(),
      currency: z.string(),
    }),
  ),
});
export type ClosePlan = z.infer<typeof planSchema>;
export const planText = (plan: ClosePlan) => `${canonicalBridge(plan)}\n`;

const byId = (left: { id: string }, right: { id: string }) => (left.id < right.id ? -1 : 1);

export function draftClose(
  head: Pick<
    ClosePlan,
    "createdAt" | "target" | "live" | "identityHmac" | "supportReference" | "preparedBy"
  >,
  record: HeldRecord,
  facts: BillingFacts,
  payments: readonly PaymentFact[],
): ClosePlan {
  return {
    format: PLAN_FORMAT,
    ...head,
    action: closeAction(record.state) ?? refuseClose("NOT_A_HELD_ORDER"),
    record,
    sessions: facts.sessions
      .filter((session) => isThisOrders(record, session.metadata))
      .map((session) => ({ id: session.id, status: session.status ?? "none" }))
      .toSorted(byId),
    subscriptions: facts.subscriptions
      .map((row) => ({ id: row.id, status: row.status }))
      .toSorted(byId),
    setAside: sortPayments(record, facts).setAside,
    refunds: payments
      .flatMap((payment) =>
        payment.refunds
          .filter((refund) => refund.status === "succeeded")
          .map(({ id, amount, currency }) => ({ id, invoice: payment.invoice, amount, currency })),
      )
      .toSorted(byId),
  };
}

export function parsePlanText(text: string, expected: string | undefined): ClosePlan {
  if (!expected || bridgeHash(text) !== expected) return refuseClose("PLAN_MISMATCH");
  try {
    return planSchema.parse(JSON.parse(text));
  } catch {
    return refuseClose("INPUT_INVALID");
  }
}
