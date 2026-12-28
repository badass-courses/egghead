type Ref = string | { id: string } | null | undefined;
const idOf = (value: Ref) => (typeof value === "string" ? value : (value?.id ?? null));

/** The reads this needs, so each app uses its own Stripe key. */
type Reader = {
  subscriptions: {
    retrieve: (
      id: string,
    ) => Promise<{ id: string; livemode: boolean; customer: Ref; status: string }>;
  };
  invoices: {
    list: (params: { subscription: string; limit: number }) => Promise<{
      has_more: boolean;
      data: Array<{ livemode: boolean; subscription?: Ref; status: string | null }>;
    }>;
  };
};
export type SessionBilling = {
  stripeSubscriptionId: string;
  subscription: string;
  invoices: Array<string | null>;
};

/** The subscription a tried card left on a Checkout session, and all its
 * invoices, read fresh. Null if no card was tried. Throws if they can't be read
 * or aren't this session's.
 */
export async function readSessionBilling(
  stripe: Reader,
  session: { subscription?: Ref; customer: Ref },
  onInvoiceError?: (error: unknown) => void,
): Promise<SessionBilling | null> {
  const id = idOf(session.subscription);
  if (!id) return null;
  const subscription = await stripe.subscriptions.retrieve(id);
  const invoices = await stripe.invoices
    .list({ subscription: id, limit: 100 })
    .catch((error: unknown) => {
      onInvoiceError?.(error);
      throw error;
    });
  if (
    subscription.id !== id ||
    !subscription.livemode ||
    idOf(subscription.customer) !== idOf(session.customer) ||
    invoices.has_more ||
    invoices.data.length === 0 ||
    invoices.data.some((invoice) => !invoice.livemode || idOf(invoice.subscription) !== id)
  )
    throw new Error("Checkout billing unavailable");
  return {
    stripeSubscriptionId: id,
    subscription: subscription.status,
    invoices: invoices.data.map(({ status }) => status),
  };
}

/** An open session can be closed: no card was tried, or it was declined or is
 * waiting on a bank prompt. The invoices are read last, so a payment can show
 * there first.
 */
export const canCloseSession = (billing: SessionBilling | null) =>
  !billing ||
  (billing.subscription === "incomplete" && billing.invoices.every((status) => status === "open"));

/** Nothing of an expired session can be paid any more. */
export const isSessionSettled = (billing: SessionBilling | null) =>
  !billing ||
  (["incomplete_expired", "canceled"].includes(billing.subscription) &&
    billing.invoices.every((status) => status === "void"));
