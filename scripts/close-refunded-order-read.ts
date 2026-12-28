// What our database and Stripe say about one held order. Reads only.
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import type { Connection } from "mysql2/promise";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { z } from "zod";
import { hasHeldPayment, sessionWasPaid } from "../apps/web/src/signup/native-signup-runtime";
import { storedEmailIs } from "../apps/web/src/signup/stored-email";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { FixedMessageError } from "../apps/web/src/subscriptions/alerts";
import { getCheckoutCustomer } from "../apps/web/src/subscriptions/checkout-customer";
import { buyerPlanOwner } from "../apps/web/src/subscriptions/guest-portal";
import { checkoutBilling } from "../apps/web/src/subscriptions/lapsed-returner";
import { customersReached, hasOverlappingBilling } from "../apps/web/src/subscriptions/pilot";
import { readPaymentPin } from "../apps/web/src/subscriptions/team-attempt";
import { isPaymentState } from "../apps/web/src/db/native-signup-intents";
import {
  refuseClose,
  sortPayments,
  stampsOf,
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

const mapped = z.array(
  z.object({
    id: z.string(),
    userId: z.string(),
    merchantAccountId: z.string(),
    identifier: z.string(),
    status: z.coerce.number(),
  }),
);
const accounts = z.array(z.object({ id: z.string(), email: z.string() }));
async function accountsAt(db: Connection, emailNormalized: string) {
  const [rows] = await db.query("SELECT id, email FROM egghead_User WHERE email = ?", [
    emailNormalized,
  ]);
  return accounts.parse(rows).filter((row) => storedEmailIs(row.email, emailNormalized));
}
async function savedCustomers(db: Connection, userIds: readonly string[]) {
  if (userIds.length === 0) return [];
  const [rows] = await db.query(
    "SELECT id, userId, merchantAccountId, identifier, status FROM egghead_MerchantCustomer WHERE userId IN (?)",
    [userIds],
  );
  return mapped.parse(rows);
}

const products = z.array(z.object({ merchantAccountId: z.string(), status: z.coerce.number() }));
/** The merchant account checkout sells memberships on. */
async function sellingAccount(db: Connection) {
  const [rows] = await db.query(
    "SELECT merchantAccountId, status FROM egghead_MerchantProduct WHERE productId = ? LIMIT 1",
    [PRO_PRODUCT],
  );
  const [product] = products.parse(rows);
  if (product?.status !== 1) throw new Error("The membership isn't on sale here");
  return product.merchantAccountId;
}

/** Customers with a plan stamped for this order or its buyer. Stripe's search
 * can lag, so this only ever adds to what the lists found. */
async function customersStamped(stripe: StripeClient, record: HeldRecord) {
  const stamps = [
    ...stampsOf(record),
    ...(record.userId === null ? [] : [["userId", record.userId] as const]),
  ];
  const found = await Promise.all(
    stamps.map(([name, value]) =>
      stripe.subscriptions.search({
        query: `metadata["${name}"]:${JSON.stringify(value)}`,
        limit: 100,
      }),
    ),
  );
  if (found.some((page) => page.has_more)) return refuseClose("STRIPE_READ_INCOMPLETE");
  return found.flatMap((page) => page.data).map((plan) => idOf(plan.customer));
}

/**
 * Every session, plan and invoice of every customer this buyer has. An address
 * can be changed on a customer after it paid, so they are also found by the
 * address each session recorded, by this order's stamps, and by our own records.
 */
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
  const [paidFrom, stamped, atAddress] = await Promise.all([
    every((page) => stripe.checkout.sessions.list({ customer_details: { email }, ...page })),
    customersStamped(stripe, record),
    accountsAt(db, email),
  ]);
  const saved = await savedCustomers(db, [
    ...atAddress.map((row) => row.id),
    ...(record.userId === null ? [] : [record.userId]),
  ]);
  const customers = [
    ...new Set([
      ...reached,
      ...saved.map((row) => row.identifier),
      ...stamped,
      ...paidFrom.map((session) => idOf(session.customer)),
      idOf(recorded?.customer),
    ]),
  ].filter((id) => id !== null);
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
  for (const session of [
    ...(recorded ? [recorded] : []),
    ...paidFrom,
    ...billing.flatMap((b) => b.sessions),
  ])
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
        paidAt: invoice.status_transitions.paid_at,
        subscription: idOf(invoice.subscription),
        amountPaid: invoice.amount_paid,
        currency: invoice.currency,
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
  Promise.all(sortPayments(record, facts).owed.map((invoice) => readPayment(stripe, invoice)));

export type BuyAgain =
  | { readonly address: string; readonly individual: boolean; readonly team: boolean }
  | { readonly address: "unread" };

const noWrite = () => Promise.reject(new Error("This only reads"));
/** Checkout's own check of the customer it would sell on: this account's address, the
 * right mode, their own. Without a saved one, checkout makes a new one. */
async function takesCustomer(
  { stripe, live }: BuyAgainDeps,
  user: z.infer<typeof accounts>[number],
  merchantAccountId: string,
  saved: z.infer<typeof mapped>[number] | undefined,
  signupIntentId: string | undefined,
) {
  if (!saved) return true;
  try {
    await getCheckoutCustomer({
      user,
      merchantAccountId,
      live,
      signupIntentId,
      adapter: {
        getMerchantCustomerForUserId: async () => ({ ...saved, createdAt: null }),
        createMerchantCustomer: noWrite,
      },
      customers: {
        retrieve: (id) => stripe.customers.retrieve(id),
        create: noWrite,
        // In test mode checkout corrects the address and goes on.
        update: async (id, { email }) => ({ id, email, livemode: live, metadata: {} }),
      },
      findCustomerOwner: async () => saved,
    });
    return true;
  } catch (error) {
    if (error instanceof FixedMessageError || error instanceof ErasureSentinelRefusal) return false;
    throw error;
  }
}

type BuyAgainDeps = { readonly stripe: StripeClient; readonly live: boolean };
/**
 * Whether checkout would take this buyer now, from the checks checkout itself
 * runs. Closing the record is only one of them: the old site can still own the
 * address, and team checkout refuses anyone with an ended egghead plan.
 *
 * `closed` is the identity whose order this has closed. They can have paid for
 * another since. A dry run leaves it out, because the order is still held.
 */
export async function readBuyAgain(
  deps: BuyAgainDeps,
  db: Connection,
  emailNormalized: string,
  closed?: string,
): Promise<BuyAgain> {
  const { stripe } = deps;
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
    const [user] = await accountsAt(db, emailNormalized);
    const userId = user?.id ?? null;
    // Checkout uses the customer saved for the account it sells on, and no other.
    const account = userId === null ? null : await sellingAccount(db);
    const saved = (await savedCustomers(db, userId === null ? [] : [userId])).find(
      (row) => row.merchantAccountId === account,
    );
    const customerId = saved?.identifier;
    const owner = userId ? await buyerPlanOwner(stripe, () => db, userId, customerId) : undefined;
    const [billing, otherBilling, taken] = await Promise.all([
      checkoutBilling(
        stripe,
        emailNormalized,
        userId ? { kind: "signed-in", userId } : { kind: "guest" },
        {
          customerId,
          now,
          owner,
          readers: () => ({ ...readers, cbUserIdForEmail: async () => userId }),
        },
      ),
      hasOverlappingBilling(stripe, emailNormalized, customerId),
      user && account ? takesCustomer(deps, user, account, saved, owner?.signupIntentId) : true,
    ]);
    return {
      address: "ours",
      individual: taken && typeof billing !== "object",
      team: taken && !otherBilling,
    };
  } catch {
    // Never a reason to undo or hide a close. The operator asks again.
    return { address: "unread" };
  }
}
