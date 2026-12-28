import { createHash } from "node:crypto";
import { assertCheckoutNotErasureSentinel } from "./erasure-sentinel";
import type { MerchantPort } from "@coursebuilder/core/ports/merchant";
import { z } from "zod";
import { isOwnCustomer } from "@egghead/core/own-plan";
import { FixedMessageError } from "./alerts";
import { cbBornCustomerMetadata, readOwnerMarker } from "@egghead/core/owner-timeline";
import { checkoutCustomerDecision } from "./ownership/routing";

type RefusalReason =
  | "customer_owned_by_rails"
  | "customer_flip_scheduled"
  | "marker_unrecognized"
  | "unverified_site";

/**
 * Checkout on a Stripe customer CourseBuilder does not own now and after every
 * scheduled flip (ADR-0001 §11). The buyer is told their billing lives elsewhere.
 */
export class CheckoutCustomerRefusedError extends FixedMessageError {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason) {
    super(`Checkout refused for this Stripe customer: ${reason}`);
    this.name = "CheckoutCustomerRefusedError";
    this.reason = reason;
  }
}

type Customer = {
  id: string;
  email: string | null;
  livemode: boolean;
  metadata: Record<string, string>;
  deleted?: void;
};
type Customers = {
  retrieve(id: string): Promise<Customer | { id: string; deleted: true }>;
  create(
    input: { email: string; metadata: Record<string, string> },
    options: { idempotencyKey: string },
  ): Promise<Customer>;
  update(id: string, input: { email: string }): Promise<Customer>;
};

/** Stripe locks the email only when Checkout receives an existing Customer with an email. */
export async function getCheckoutCustomer(input: {
  user: { id: string; email: string | null };
  merchantAccountId: string;
  live: boolean;
  adapter: Pick<MerchantPort, "getMerchantCustomerForUserId" | "createMerchantCustomer">;
  customers: Customers;
  /** Lookup by immutable Stripe id, not the returning actor's user id. */
  findCustomerOwner(customerId: string): Promise<{ userId: string } | null>;
  /** The saved customer came from this buyer's own signed-out purchase
   * (buyerPlanOwner), so it names the purchase's intent and no user. */
  signupIntentId?: string | undefined;
  /** Epoch seconds; defaults to now. */
  now?: number;
}) {
  const { user, merchantAccountId, live, adapter, customers } = input;
  await assertCheckoutNotErasureSentinel(user);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const parsedEmail = z.email().safeParse(user.email);
  if (!parsedEmail.success) throw new FixedMessageError("Checkout requires a valid account email");
  const email = parsedEmail.data;
  const mapping = await adapter.getMerchantCustomerForUserId(user.id);
  if (mapping) {
    await assertCheckoutNotErasureSentinel({ id: mapping.userId }, mapping.identifier);
    const owner = await input.findCustomerOwner(mapping.identifier);
    if (owner) await assertCheckoutNotErasureSentinel({ id: owner.userId }, mapping.identifier);
  }
  if (
    mapping &&
    (mapping.userId !== user.id ||
      mapping.merchantAccountId !== merchantAccountId ||
      mapping.status !== 1)
  )
    throw new FixedMessageError(
      "The account's Stripe customer mapping does not match this checkout",
    );
  const key = createHash("sha256")
    .update(JSON.stringify([merchantAccountId, live, user.id, email]))
    .digest("hex");
  let customer = mapping
    ? await customers.retrieve(mapping.identifier)
    : await customers.create(
        // A customer CourseBuilder creates is CourseBuilder's from the start (cb@0).
        {
          email,
          metadata: {
            userId: user.id,
            site: "egghead.io",
            egghead_checkout: "membership-v1",
            ...cbBornCustomerMetadata(),
          },
        },
        { idempotencyKey: `membership-customer-${key}-cb-born` },
      );
  const owner = await input.findCustomerOwner(customer.id);
  if (owner) await assertCheckoutNotErasureSentinel({ id: owner.userId }, customer.id);
  if (!customer.deleted)
    await assertCheckoutNotErasureSentinel(
      { id: customer.metadata["userId"] ?? null, email: customer.email },
      customer.id,
    );
  if (
    customer.deleted ||
    customer.livemode !== live ||
    (customer.metadata["userId"] && customer.metadata["userId"] !== user.id)
  )
    throw new FixedMessageError("Stripe customer does not belong to this account and mode");
  // Reused or just created, the customer must be CourseBuilder's now and after
  // every scheduled flip; a Rails customer is moved by a batch, never by checkout.
  const decision = checkoutCustomerDecision({
    customerMarker: readOwnerMarker(customer.metadata),
    now,
  });
  if (decision.action === "refuse") throw new CheckoutCustomerRefusedError(decision.reason);
  // The Rails daily invoice job requires an explicit Egghead site. Only
  // Rails can resolve a legacy client_id, so ask Support before reusing one.
  const site = customer.metadata["site"];
  if (
    (site !== "egghead" && site !== "egghead.io") ||
    customer.metadata["client_id"] ||
    (live &&
      !isOwnCustomer(customer.metadata, {
        userId: user.id,
        // Only a customer our own row ties to this buyer.
        signupIntentId: mapping ? input.signupIntentId : undefined,
      }))
  )
    throw new CheckoutCustomerRefusedError("unverified_site");
  if (live && customer.email !== email) throw new CheckoutCustomerRefusedError("unverified_site");
  if (customer.email !== email) customer = await customers.update(customer.id, { email });
  if (customer.email !== email)
    throw new FixedMessageError("Could not bind checkout to the account email");
  if (!mapping) {
    try {
      const saved = await adapter.createMerchantCustomer({
        userId: user.id,
        merchantAccountId,
        identifier: customer.id,
      });
      if (
        !saved ||
        saved.userId !== user.id ||
        saved.identifier !== customer.id ||
        saved.merchantAccountId !== merchantAccountId
      )
        throw new FixedMessageError("Could not save the account's Stripe customer");
    } catch (error) {
      // Concurrent checkout requests can create the same idempotent Stripe customer.
      const saved = await adapter.getMerchantCustomerForUserId(user.id);
      if (
        !saved ||
        saved.status !== 1 ||
        saved.identifier !== customer.id ||
        saved.merchantAccountId !== merchantAccountId
      )
        throw error;
    }
  }
  return customer.id;
}
