import type { CourseBuilderCoreEvents } from "@coursebuilder/core/events";
import type { NEW_SUBSCRIPTION_CREATED_EVENT } from "@coursebuilder/core/events/commerce";
import type {
  STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT,
  STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT,
} from "@coursebuilder/core/events/stripe";
import { getEggheadRuntime } from "../runtime";
import type { EggheadSubscriptionEvents } from "./webhook-contract";
import { PRO_PRODUCT } from "./public-offer";
import { FixedMessageError } from "./alerts";

type MembershipMessages = EggheadSubscriptionEvents &
  Pick<
    CourseBuilderCoreEvents,
    | typeof NEW_SUBSCRIPTION_CREATED_EVENT
    | typeof STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT
    | typeof STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT
  >;

export type WebMembershipEvents = {
  [K in keyof MembershipMessages as `egghead-web/${K}`]: Omit<MembershipMessages[K], "name"> & {
    name: `egghead-web/${K}`;
  };
};

/** Production shares an Inngest environment with the old site and CourseBuilder.
 * Scope triggers and deduplication keys even while sales are closed. Local Pro
 * rehearsals run the very same path. Legacy local fixtures use the generic SDK.
 */
export function membershipTopic<const T extends string>(value: T): T | `egghead-web/${T}` {
  if (
    getEggheadRuntime() === "local" &&
    process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] !== PRO_PRODUCT
  )
    return value;
  return `egghead-web/${value}`;
}

/** A transport's schema, HTTP or SDK failure must never be mistaken for
 * permanently malformed Stripe data and acknowledged on the webhook. */
export async function publishMembershipEvent(send: () => Promise<unknown>) {
  try {
    await send();
  } catch {
    throw new FixedMessageError("Membership event delivery is unavailable");
  }
}
