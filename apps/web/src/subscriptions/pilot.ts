import { isMembershipCustomer, membershipDestination } from "@egghead/core/membership-offer";
export { isMembershipCustomer } from "@egghead/core/membership-offer";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { builderPortal } from "./builder-payments";
import { productionWriterRequested } from "./production";
import { FixedMessageError, reportSubscriptionAlert, reportUnreadable } from "./alerts";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import {
  guestCustomerIntent,
  isGuestOrder,
  isOver,
  isOwnPlan,
  stillOwes,
  type PlanOwner,
} from "@egghead/core/own-plan";

type StripeClient = StripePaymentAdapter["stripe"];

export function isIndividualSelection(offer: unknown, seats: unknown) {
  return offer === "individual" && seats === 1;
}

/** Whether a plan is egghead's: by its site, or by what it sells. */
export function isEggheadPlan(plan: {
  readonly metadata: Readonly<Record<string, string>>;
  readonly items: { readonly data: readonly unknown[] };
}) {
  return (
    plan.metadata["site"] === "egghead.io" ||
    plan.metadata["site"] === "egghead" ||
    plan.items.data.some((item) => isEggheadSubscription({ items: { data: [item] } }, {}))
  );
}

/** What a history read found. `ended` names the customers holding ended plans;
 * `own` is the buyer's own CB customer, if it is one of them. */
type BillingHistory =
  | { readonly kind: "none" }
  | { readonly kind: "overlap" }
  | { readonly kind: "unmatched" }
  | {
      readonly kind: "ended";
      readonly customers: ReadonlySet<string>;
      readonly own: string | null;
    };

/**
 * Egghead subscriptions on every customer this email reaches, without any
 * invoice or balance read:
 * - `overlap`: anything that could still bill or grant, or an incomplete read;
 * - `ended`: only egghead subscriptions that are `canceled` with `ended_at`
 *   set. One on the buyer's own CB customer counts only with `owner`, and only
 *   if it was theirs; without `owner` it is an `overlap`;
 * - `unmatched`: with `owner`, an ended plan on their own CB customer that doesn't
 *   name them, and nothing that is an `overlap`. Refused like one;
 * - `none`: no egghead subscription at all.
 *
 * Stripe list is current but case-sensitive. Search additionally finds old
 * mixed-case spellings. Never reuse a result as proof of identity or ownership.
 */
async function billingHistory(
  stripe: StripeClient,
  email: string,
  customerId?: string,
  paidSubscriptionId?: string,
  reserveCustomer = false,
  reached?: ReadonlySet<string>,
  triedSubscriptionId?: string,
  owner?: PlanOwner,
): Promise<BillingHistory> {
  const overlap = { kind: "overlap" } as const;
  const listed = reached ?? (await customersReached(stripe, email));
  if (!listed) return overlap;
  const ids = new Set<string>();
  if (customerId) ids.add(customerId);
  for (const id of listed) ids.add(id);
  return historyOver(
    stripe,
    ids,
    customerId,
    paidSubscriptionId,
    reserveCustomer,
    triedSubscriptionId,
    owner,
  );
}

/**
 * Every Stripe customer an address reaches, or null for an incomplete read.
 * Stripe list is current but case-sensitive, so it runs for the address as
 * given and lowercased; search additionally finds old mixed-case spellings
 * once indexed.
 */
export async function customersReached(
  stripe: StripeClient,
  email: string,
): Promise<ReadonlySet<string> | null> {
  const ids = new Set<string>();
  const normalized = email.trim().toLowerCase();
  const exact = [...new Set([email, normalized])];
  const pages = await Promise.all(
    exact.map((value) => stripe.customers.list({ email: value, limit: 25 })),
  );
  for (const page of pages) {
    if (page.has_more) return null;
    for (const customer of page.data) ids.add(customer.id);
  }
  const match = await stripe.customers.search({
    query: `email:${JSON.stringify(normalized)}`,
    limit: 25,
  });
  if (match.has_more) return null;
  for (const customer of match.data) ids.add(customer.id);
  return ids;
}

/** billingHistory's verdict over a known set of customers. */
async function historyOver(
  stripe: StripeClient,
  ids: ReadonlySet<string>,
  customerId?: string,
  paidSubscriptionId?: string,
  reserveCustomer = false,
  triedSubscriptionId?: string,
  owner?: PlanOwner,
): Promise<BillingHistory> {
  const overlap = { kind: "overlap" } as const;
  // Very large histories and incomplete reads require review before checkout.
  // A checkout that will create the buyer's customer counts it now, so its
  // fulfilment read (which includes that customer) sees no more than this.
  if (ids.size + (reserveCustomer ? 1 : 0) > 10) return overlap;
  const histories = await Promise.all(
    Array.from(ids, async (customer) => ({
      customer,
      page: await readEndedPlan("plans", () =>
        stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
      ),
    })),
  );
  let foundPurchase = false;
  let unmatched = false;
  const ended = new Set<string>();
  for (const { customer, page } of histories) {
    if (page.has_more) return overlap;
    for (const sub of page.data) {
      if (
        paidSubscriptionId &&
        customer === customerId &&
        sub.id === paidSubscriptionId &&
        sub.customer === customerId &&
        !foundPurchase
      ) {
        foundPurchase = true;
        continue;
      }
      // A subscription whose items were cut short or are missing can't be
      // read as egghead or not, whatever its status.
      if (sub.items.has_more || sub.items.data.length === 0) return overlap;
      // Incomplete, expired attempts never became memberships.
      if (sub.status === "incomplete_expired") continue;
      // Nor has a card declined on the session this buyer is going back to.
      if (sub.status === "incomplete" && sub.id === triedSubscriptionId) continue;
      if (customer === customerId) {
        if (!owner || !isOver(sub)) return overlap;
        if (isOwnPlan(sub.metadata, owner)) ended.add(customer);
        else unmatched = true;
        continue;
      }
      if (isEggheadPlan(sub)) {
        // Everything that isn't over, including cancel_at_period_end, can
        // still bill or still grants Rails access.
        if (!isOver(sub)) return overlap;
        ended.add(customer);
      }
    }
  }
  if (unmatched) return { kind: "unmatched" };
  // Stripe list can lag a just-completed checkout. Retry the read rather
  // than treating a missing purchase as evidence of no other billing.
  if (paidSubscriptionId && !foundPurchase)
    throw new FixedMessageError("Membership payment not visible yet");
  if (ended.size === 0) return { kind: "none" };
  return {
    kind: "ended",
    customers: ended,
    own: customerId !== undefined && ended.has(customerId) ? customerId : null,
  };
}

const UNREADABLE = {
  plans: "plans-unreadable",
  charges: "charges-unreadable",
  invoices: "invoices-unreadable",
  owner: "plan-owner-unreadable",
} as const;

/** A read about a customer's plans failed. That is never a no: not "no plan", not
 * "no dispute", not "nothing owed", not "somebody else's plan". */
export class EndedPlanUnreadError extends FixedMessageError {
  readonly unread: keyof typeof UNREADABLE;
  constructor(unread: keyof typeof UNREADABLE, cause: unknown) {
    super("A customer's billing records could not be read");
    this.name = "EndedPlanUnreadError";
    this.unread = unread;
    this.cause = cause;
  }
}

/** Our rows name a customer that Stripe doesn't have. Asking again won't find it, so
 * a person has to look. */
export class MissingCustomerError extends FixedMessageError {
  constructor() {
    super("A customer on record is missing at Stripe");
    this.name = "MissingCustomerError";
  }
}
export const missingAtStripe = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "resource_missing";

/** Logged here, so that checkout, delivery and the refund tool all say it. */
export async function readEndedPlan<T>(
  what: keyof typeof UNREADABLE,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (missingAtStripe(error)) {
      reportSubscriptionAlert("plan-customer-missing", { read: what });
      throw new MissingCustomerError();
    }
    reportUnreadable(UNREADABLE[what], error);
    throw new EndedPlanUnreadError(what, error);
  }
}

/** Whether any charge on this customer was ever disputed, won or lost. More charges
 * than one page holds need a person, so they count as disputed, and so
 * does a charge that doesn't say. */
async function everDisputed(stripe: StripeClient, customer: string): Promise<boolean> {
  const page = await readEndedPlan("charges", () => stripe.charges.list({ customer, limit: 100 }));
  return page.has_more || page.data.some((charge) => !Object.is(charge.disputed, false));
}

/**
 * Billing this email already has with egghead, for an individual
 * fresh-customer checkout only (lapsed-returner.ts):
 * - `overlap`: anything that could still bill or grant (or an incomplete read);
 * - `unmatched`: only ended subscriptions, but one on the buyer's own CB customer
 *   isn't provably theirs (see billingHistory);
 * - `owes`: only ended subscriptions, but one of their customers still owes
 *   money or can't be read (see stillOwes);
 * - `disputed`: only ended subscriptions, but a charge on the buyer's own CB
 *   customer was disputed (see everDisputed);
 * - `ended`: only ended subscriptions, on customers that owe nothing. A lapsed
 *   Rails payer, who may buy again on a fresh CB customer once the caller has
 *   also checked suppression and the legacy index;
 * - `none`: no egghead billing at all, or with `owner` only this person's own
 *   ended plans on their own CB customer, with nothing owed or disputed.
 */
export async function billingOverlap(
  stripe: StripeClient,
  email: string,
  customerId?: string,
  paidSubscriptionId?: string,
  /** The customers this email reaches, when the caller already listed them. */
  reached?: ReadonlySet<string>,
  /** Lets this person buy again after a plan on `customerId` has ended. */
  owner?: PlanOwner,
): Promise<"none" | "ended" | "owes" | "disputed" | "unmatched" | "overlap"> {
  // No customer yet means the checkout will create one: reserve its slot.
  const history = await billingHistory(
    stripe,
    email,
    customerId,
    paidSubscriptionId,
    customerId === undefined,
    reached,
    undefined,
    owner,
  );
  if (history.kind !== "ended") return history.kind;
  const owing = await readEndedPlan("invoices", () =>
    Promise.all(Array.from(history.customers, (customer) => stillOwes(stripe, customer))),
  );
  if (owing.some(Boolean)) return "owes";
  if (history.own !== null) {
    if (await everDisputed(stripe, history.own)) return "disputed";
    // Nothing from the old site to ask routing about.
    if (history.customers.size === 1) return "none";
  }
  return "ended";
}

/**
 * Egghead billing on customers a second address reaches that `covered` does
 * not: the paying Stripe customer's email, when it differs from the account's
 * (PR 230 r6). `covered` is what the account's own read already judged, plus
 * the buyer's CB customer. Only these customers are judged here, so a Rails
 * customer both spellings reach is judged once, by the account's routed
 * check. Any egghead subscription on them refuses, ended or not, since that
 * history was never routed; so does an incomplete read. The review cap
 * counts every distinct customer either address reaches, as one read over
 * both would (PR 230 r7).
 */
export async function uncoveredBillingOverlap(
  stripe: StripeClient,
  email: string,
  covered: ReadonlySet<string>,
): Promise<boolean> {
  const reached = await customersReached(stripe, email);
  if (!reached) return true;
  if (new Set([...covered, ...reached]).size > 10) return true;
  const uncovered = new Set(Array.from(reached).filter((id) => !covered.has(id)));
  if (uncovered.size === 0) return false;
  return (await historyOver(stripe, uncovered)).kind !== "none";
}

/**
 * What egghead billing the email has, other than incomplete, expired attempts.
 * Team checkout sells only on `none`: `ended` is there so a refusal can say in
 * the log that every earlier plan is over. With `owner` that includes the ones they
 * bought signed in on their customer here. One there that doesn't name them is an
 * `overlap`. No invoice is read.
 * `triedSubscriptionId` is the unfinished subscription of the open session the
 * buyer is resuming, if a card was tried there.
 */
export async function strictBilling(
  stripe: StripeClient,
  email: string,
  customerId?: string,
  paidSubscriptionId?: string,
  triedSubscriptionId?: string,
  owner?: PlanOwner,
): Promise<"none" | "ended" | "overlap"> {
  const history = await billingHistory(
    stripe,
    email,
    customerId,
    paidSubscriptionId,
    false,
    undefined,
    triedSubscriptionId,
    owner,
  );
  return history.kind === "unmatched" ? "overlap" : history.kind;
}

/** True when the email has any egghead subscription, ended or not (strictBilling). */
export async function hasOverlappingBilling(...input: Parameters<typeof strictBilling>) {
  return (await strictBilling(...input)) !== "none";
}

const disabled = z.object({ enabled: z.literal(false) });
const enabled = z.object({ enabled: z.literal(true) });
const portalSettings = (flow: PortalFlow, invoices: boolean) =>
  z.object({
    id: z.string(),
    active: z.literal(true),
    livemode: z.literal(true),
    is_default: z.literal(false),
    default_return_url: z.string(),
    metadata: z.object({ egghead_portal: z.string() }),
    features: z
      .object({
        // Manage cancels at period end. The past_due cancel profile cancels
        // immediately, which turns off collection of the failed renewal (Stripe,
        // subscription statuses: canceled), and offers nothing else.
        subscription_cancel: z.object({
          enabled: z.literal(true),
          mode: z.literal(flow === "cancel" ? "immediately" : "at_period_end"),
          proration_behavior: z.literal("none"),
          // Stripe needs reason options on every profile; the cancel one must not ask.
          cancellation_reason: flow === "cancel" ? disabled : z.unknown().optional(),
        }),
        payment_method_update: flow === "cancel" ? disabled : enabled,
        subscription_update: disabled,
        customer_update: disabled,
        // Past invoices show on Manage at the apex only; builder checks the same.
        invoice_history: invoices && flow !== "cancel" ? enabled : disabled,
        // A portal feature Stripe adds later must read back off.
      })
      .catchall(disabled),
  });

/** The pinned profile for one flow, read back. Never Stripe's account default,
 * which allows plan and quantity changes. */
export async function membershipPortalConfiguration(stripe: StripeClient, flow?: PortalFlow) {
  const id =
    process.env[
      flow === "cancel"
        ? "SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION"
        : "SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION"
    ];
  const destination = membershipDestination(process.env["NEXT_PUBLIC_APP_URL"]);
  if (!id || !destination) throw new FixedMessageError("Membership portal is not configured");
  const config = portalSettings(flow, destination.portalInvoices).safeParse(
    await stripe.billingPortal.configurations.retrieve(id),
  );
  if (
    !config.success ||
    config.data.id !== id ||
    config.data.default_return_url !== destination.profile ||
    config.data.metadata.egghead_portal !==
      (flow === "cancel" ? destination.cancelPortalLabel : destination.portalLabel)
  )
    throw new FixedMessageError("Unsafe membership portal configuration");
  return { configuration: id, returnUrl: destination.profile };
}

export async function membershipPortal(
  stripe: StripeClient,
  customerId: string,
  subscriptionId: string,
  userId: string,
  flow?: PortalFlow,
  /** Our own rows say this user owns this plan and customer. Asked only for a
   * customer from a signed-out purchase, which names no user. */
  ownsPlan: () => Promise<boolean> = async () => false,
) {
  const record = await stripe.customers.retrieve(customerId);
  if (record.deleted || !record.livemode || record.id !== customerId) return null;
  const intent = guestCustomerIntent(record.metadata);
  if (intent === null ? !isMembershipCustomer(record.metadata, userId) : !(await ownsPlan()))
    return null;
  const history = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 100,
  });
  if (
    history.has_more ||
    !history.data.length ||
    !history.data.some((row) => row.id === subscriptionId) ||
    !history.data.every(
      (row) =>
        row.customer === customerId &&
        row.livemode &&
        // The ended purchase that made this customer.
        ((intent !== null &&
          row.id !== subscriptionId &&
          (row.status === "canceled" || row.status === "incomplete_expired") &&
          isGuestOrder(row.metadata, intent)) ||
          (row.metadata["userId"] === userId &&
            row.metadata["productId"] === "egghead-pro" &&
            z.uuid().safeParse(row.metadata["egghead_checkout_id"]).success &&
            row.metadata["egghead_checkout"] === "membership-v1" &&
            row.metadata["egghead_owner"] === "cb" &&
            row.metadata["site"] === "egghead.io" &&
            (row.id === subscriptionId ||
              row.status === "canceled" ||
              row.status === "incomplete_expired"))),
    )
  )
    return null;
  const { configuration, returnUrl } = await membershipPortalConfiguration(stripe, flow);
  if (productionWriterRequested())
    return builderPortal({
      action: "portal",
      customerId,
      subscriptionId,
      userId,
      ...(intent === null ? {} : { signupIntentId: intent }),
      ...(flow ? { flow } : {}),
    });
  return openPortalSession(stripe, { customerId, subscriptionId, flow }, configuration, returnUrl);
}

/** The `cancel` flow is Stripe's subscription_cancel deep link, for a past_due plan.
 * It opens only on the cancel profile, which cancels immediately. Stripe's own page
 * may offer no cancel for such a plan, or one that only ends it later while Stripe
 * keeps charging the card, so builder opens Manage without it. */
export type PortalFlow = "cancel" | undefined;

export function portalFlowData(subscriptionId: string, flow: PortalFlow, returnUrl: string) {
  return flow === "cancel"
    ? {
        flow_data: {
          type: "subscription_cancel" as const,
          subscription_cancel: { subscription: subscriptionId },
          after_completion: { type: "redirect" as const, redirect: { return_url: returnUrl } },
        },
      }
    : {};
}

export async function openPortalSession(
  stripe: StripeClient,
  input: { customerId: string; subscriptionId: string; flow?: PortalFlow },
  configuration: string,
  returnUrl: string,
) {
  // Without a configuration Stripe uses the account default; never open that.
  if (!/^bpc_[a-zA-Z0-9]+$/.test(configuration)) return null;
  const session = await stripe.billingPortal.sessions.create({
    customer: input.customerId,
    configuration,
    return_url: returnUrl,
    ...portalFlowData(input.subscriptionId, input.flow, returnUrl),
  });
  const configured =
    typeof session.configuration === "string" ? session.configuration : session.configuration?.id;
  return session.livemode &&
    session.customer === input.customerId &&
    configured === configuration &&
    new URL(session.url).origin === "https://billing.stripe.com" &&
    (input.flow === "cancel"
      ? session.flow?.type === "subscription_cancel" &&
        session.flow.subscription_cancel?.subscription === input.subscriptionId
      : session.flow == null)
    ? session.url
    : null;
}
