import {
  isMembershipCustomer,
  isSignupGuestCustomer,
  NATIVE_SIGNUP_MARK,
  PRO_PRODUCT,
} from "./membership-offer";

// Which Stripe customers and plans are one person's own. Web and the builder read
// the same rules, so they can't disagree about who may buy again or see a bill.
type Tags = Record<string, string>;

/** The buyer, and the signup intent on their customer if a signed-out purchase made
 * it. That customer never gets a user id: web proves the owner from its own rows and
 * names the intent, and the Stripe facts are checked against exactly that intent. */
export type PlanOwner = {
  readonly userId: string;
  readonly signupIntentId?: string | undefined;
};

const UUID_V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

/** A CourseBuilder membership order this user placed signed in: individual, or
 * (`team`) a native team order. */
export function isUserOrder(tags: Tags | null, userId: string, team = false) {
  return Boolean(
    tags &&
    tags["site"] === "egghead.io" &&
    tags["egghead_checkout"] === "membership-v1" &&
    tags["egghead_owner"] === "cb" &&
    !tags["client_id"] &&
    tags["userId"] === userId &&
    tags["organizationId"] &&
    tags["bulk"] === (team ? "true" : "false") &&
    // Only a team order carries the team tag.
    tags["egghead_team"] === (team ? "team-volume-v1" : undefined) &&
    tags["productId"] === PRO_PRODUCT &&
    tags["priceId"] &&
    tags["egghead_checkout_id"],
  );
}

/** The stamp a signed-out checkout puts on its subscription: an individual signup or
 * a team signup, bound to exactly this intent and to no user. */
export function isGuestOrder(tags: Tags | null, signupIntentId: string) {
  if (
    !tags ||
    tags["userId"] ||
    tags["client_id"] ||
    tags["site"] !== "egghead.io" ||
    tags["egghead_checkout"] !== "membership-v1" ||
    tags["egghead_owner"] !== "cb" ||
    tags["signup"] !== NATIVE_SIGNUP_MARK ||
    tags["signup_intent_id"] !== signupIntentId ||
    tags["egghead_checkout_id"] !== signupIntentId ||
    tags["productId"] !== PRO_PRODUCT ||
    !tags["priceId"]
  )
    return false;
  if (tags["bulk"] === "false") return !tags["egghead_team"];
  return tags["bulk"] === "true" && tags["egghead_team"] === "team-volume-v1";
}

/** A plan this person bought here: signed in, or signed out on their own intent. */
export function isOwnPlan(tags: Tags | null, owner: PlanOwner) {
  return (
    isUserOrder(tags, owner.userId) ||
    isUserOrder(tags, owner.userId, true) ||
    (owner.signupIntentId !== undefined && isGuestOrder(tags, owner.signupIntentId))
  );
}

/** The intent on a customer a signed-out purchase made, or null for any other. */
export function guestCustomerIntent(metadata: Tags): string | null {
  const intent = metadata["signup_intent_id"] ?? "";
  return UUID_V4.test(intent) && isSignupGuestCustomer(metadata, intent) ? intent : null;
}

/** With an intent, only that intent's customer. Without one, only the user's own. */
export function isOwnCustomer(metadata: Tags, owner: PlanOwner) {
  return owner.signupIntentId === undefined
    ? isMembershipCustomer(metadata, owner.userId)
    : isSignupGuestCustomer(metadata, owner.signupIntentId);
}

/** Ended for good: Stripe never bills or reactivates a canceled subscription. */
export function isOver(plan: { status: string; ended_at: number | null }) {
  return plan.status === "canceled" && typeof plan.ended_at === "number";
}

type OpenStatus = "open" | "uncollectible" | "draft";
type DebtReader = {
  readonly invoices: {
    list(query: {
      customer: string;
      status: OpenStatus;
      limit: number;
    }): PromiseLike<{ data: readonly unknown[]; has_more: boolean }>;
  };
  readonly customers: { retrieve(id: string): PromiseLike<object> };
};

/**
 * Money a customer with an ended plan may still owe or be charged: an open,
 * uncollectible or draft invoice (a draft finalises and can charge after the
 * cancel), a debit balance, or a deleted or unreadable customer.
 */
export async function stillOwes(stripe: DebtReader, customer: string): Promise<boolean> {
  const list = (status: OpenStatus) => stripe.invoices.list({ customer, status, limit: 1 });
  const [open, uncollectible, draft, record] = await Promise.all([
    list("open"),
    list("uncollectible"),
    list("draft"),
    stripe.customers.retrieve(customer),
  ]);
  const balance = "balance" in record ? record.balance : undefined;
  return (
    [open, uncollectible, draft].some((page) => page.data.length > 0 || page.has_more) ||
    ("deleted" in record && record.deleted === true) ||
    typeof balance !== "number" ||
    balance > 0
  );
}
