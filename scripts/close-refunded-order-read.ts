// What our database and Stripe say about one held order. Reads only.
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { hasHeldPayment, sessionWasPaid } from "../apps/web/src/signup/native-signup-runtime";
import { storedEmailIs } from "../apps/web/src/signup/stored-email";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { checkoutBilling } from "../apps/web/src/subscriptions/lapsed-returner";
import { customersReached, hasOverlappingBilling } from "../apps/web/src/subscriptions/pilot";
import { readPaymentPin } from "../apps/web/src/subscriptions/team-attempt";
import { isPaymentState } from "../apps/web/src/db/native-signup-intents";
import {
  owedInvoices,
  refuseClose,
  type BillingFacts,
  type HeldRecord,
  type InvoiceFact,
  type PaymentFact,
  type SessionFact,
} from "./close-refunded-order-model";

export type StripeClient = StripePaymentAdapter["stripe"];

const recordRows = z.array(
  z.object({
    intentId: z.string(),
    state: z.string(),
    attempt: z.number(),
    attemptOrder: z.string().nullable(),
    sessionId: z.string().nullable(),
    sessionExpiresAt: z.coerce.number().nullable(),
    createdAt: z.coerce.number(),
    userId: z.string().nullable(),
  }),
);

/** Whole seconds, computed by MySQL, so no connection setting moves them. */
export async function readRecord(
  db: Connection,
  identityHmac: string,
  lock = false,
): Promise<HeldRecord | null> {
  const [rows] = await db.query(
    `SELECT intentId, state, attempt, attemptOrder, sessionId, userId,
            TIMESTAMPDIFF(SECOND, '1970-01-01', sessionExpiresAt) AS sessionExpiresAt,
            TIMESTAMPDIFF(SECOND, '1970-01-01', createdAt) AS createdAt
       FROM egghead_NativeSignupIntent WHERE identityHmac = ?${lock ? " FOR UPDATE" : ""}`,
    [identityHmac],
  );
  const [row] = recordRows.parse(rows);
  if (!row) return null;
  const { attemptOrder, ...record } = row;
  // Older individual orders keep other terms in this column.
  const pinned = isPaymentState(row.state) && attemptOrder !== null;
  return { ...record, attemptId: pinned ? readPaymentPin(attemptOrder).id : null };
}

const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : (value?.id ?? null);

const MAX_PAGES = 20;
/** Every page, or a refusal: half a list never proves that nothing is owed. */
async function every<T extends { id: string }>(
  read: (page: { limit: number; starting_after?: string }) => Promise<{
    data: T[];
    has_more: boolean;
  }>,
  after?: string,
  pages = 1,
): Promise<T[]> {
  const page = await read({ limit: 100, ...(after ? { starting_after: after } : {}) });
  if (!page.has_more) return page.data;
  const last = page.data.at(-1);
  if (!last || pages >= MAX_PAGES) return refuseClose("STRIPE_READ_INCOMPLETE");
  return [...page.data, ...(await every(read, last.id, pages + 1))];
}

type Session = Awaited<ReturnType<StripeClient["checkout"]["sessions"]["list"]>>["data"][number];
const sessionFact = (session: Session): SessionFact => ({
  id: session.id,
  status: session.status,
  paymentStatus: session.payment_status,
  expiresAt: session.expires_at,
  metadata: session.metadata ?? {},
  subscription: idOf(session.subscription),
  invoice: idOf(session.invoice),
});

const mapped = z.array(z.object({ identifier: z.string() }));

/** Every session, plan and invoice of every customer this buyer has. */
export async function readBilling(
  stripe: StripeClient,
  db: Connection,
  email: string,
  record: HeldRecord,
): Promise<BillingFacts> {
  const reached = await customersReached(stripe, email);
  if (!reached) return refuseClose("STRIPE_READ_INCOMPLETE");
  const recorded = record.sessionId
    ? await stripe.checkout.sessions.retrieve(record.sessionId)
    : null;
  const [saved] = record.userId
    ? await db.query("SELECT identifier FROM egghead_MerchantCustomer WHERE userId = ?", [
        record.userId,
      ])
    : [[]];
  const recordedCustomer = idOf(recorded?.customer);
  const customers = [
    ...new Set([
      ...reached,
      ...mapped.parse(saved).map((row) => row.identifier),
      ...(recordedCustomer ? [recordedCustomer] : []),
    ]),
  ];
  const billing = await Promise.all(
    customers.map(async (customer) => ({
      sessions: await every((page) => stripe.checkout.sessions.list({ customer, ...page })),
      subscriptions: await every((page) =>
        stripe.subscriptions.list({ customer, status: "all", ...page }),
      ),
      invoices: await every((page) => stripe.invoices.list({ customer, ...page })),
    })),
  );
  const sessions = new Map<string, SessionFact>();
  for (const session of [...(recorded ? [recorded] : []), ...billing.flatMap((b) => b.sessions)])
    if (!sessions.has(session.id)) sessions.set(session.id, sessionFact(session));
  return {
    sessions: [...sessions.values()],
    subscriptions: billing
      .flatMap((b) => b.subscriptions)
      .map(({ id, status, created, metadata }) => ({ id, status, created, metadata })),
    invoices: billing
      .flatMap((b) => b.invoices)
      .map((invoice) => ({
        id: invoice.id,
        status: invoice.status,
        created: invoice.created,
        subscription: idOf(invoice.subscription),
        amountPaid: invoice.amount_paid,
        charge: idOf(invoice.charge),
      })),
  };
}

async function readPayment(
  stripe: StripeClient,
  { id, charge }: InvoiceFact,
): Promise<PaymentFact> {
  // Paid some other way: a person has to look.
  if (!charge) return { invoice: id, charged: null, disputed: false, refunds: [] };
  const [taken, disputes, refunds] = await Promise.all([
    stripe.charges.retrieve(charge),
    stripe.disputes.list({ charge, limit: 1 }),
    every((page) => stripe.refunds.list({ charge, ...page })),
  ]);
  return {
    invoice: id,
    charged: taken.amount_captured,
    disputed: taken.disputed || disputes.data.length > 0,
    refunds: refunds.map((row) => ({
      id: row.id,
      status: row.status,
      amount: row.amount,
      currency: row.currency,
    })),
  };
}

/** The money behind every paid invoice that has to be refunded. */
export const readPayments = (stripe: StripeClient, record: HeldRecord, facts: BillingFacts) =>
  Promise.all(owedInvoices(record, facts).owed.map((invoice) => readPayment(stripe, invoice)));

const accounts = z.array(z.object({ id: z.string(), email: z.string() }));

export type BuyAgain =
  | { readonly address: string; readonly individual: boolean; readonly team: boolean }
  | { readonly address: "unread" };

/**
 * Whether checkout would take this buyer now, from the checks checkout itself
 * runs. Closing the record is only one of them: the old site can still own the
 * address, and team checkout refuses anyone with an ended egghead plan.
 *
 * `closed` is the identity whose order this has closed. They can have paid for
 * another since. A dry run leaves it out, because the order is still held.
 */
export async function readBuyAgain(
  stripe: StripeClient,
  db: Connection,
  emailNormalized: string,
  closed?: string,
): Promise<BuyAgain> {
  try {
    const now = Date.now();
    const readers = mysqlSignupRouteReaders(db);
    const route = await resolvePaidSignupRoute({ emailNormalized, now }, readers);
    if (route.kind === "rails") return { address: route.reason, individual: false, team: false };
    const paidAgain = async (sessionId: string) => {
      const paid = sessionWasPaid(await stripe.checkout.sessions.retrieve(sessionId));
      if (paid === null) throw new Error("Can't tell if the next order was paid");
      return paid;
    };
    if (closed && (await hasHeldPayment(db, closed, paidAgain)))
      return { address: "payment_held", individual: false, team: false };
    const [found] = await db.query("SELECT id, email FROM egghead_User WHERE email = ? LIMIT 5", [
      emailNormalized,
    ]);
    const userId =
      accounts.parse(found).find((row) => storedEmailIs(row.email, emailNormalized))?.id ?? null;
    const [saved] = userId
      ? await db.query("SELECT identifier FROM egghead_MerchantCustomer WHERE userId = ?", [userId])
      : [[]];
    const customerId = mapped.parse(saved)[0]?.identifier;
    const [billing, otherBilling] = await Promise.all([
      checkoutBilling(
        stripe,
        emailNormalized,
        userId ? { kind: "signed-in", userId } : { kind: "guest" },
        { customerId, now, readers: () => ({ ...readers, cbUserIdForEmail: async () => userId }) },
      ),
      hasOverlappingBilling(stripe, emailNormalized, customerId),
    ]);
    return { address: "ours", individual: billing !== "refused", team: !otherBilling };
  } catch {
    // Never a reason to undo or hide a close. The operator asks again.
    return { address: "unread" };
  }
}
