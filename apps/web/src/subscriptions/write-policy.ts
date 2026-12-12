import { assertCommerceWritesAllowed } from "../db/local-docker";
import { getEnv } from "../env";
import { FixedMessageError } from "./alerts";

import { productionWriterRequested, subscriptionWriterOptions } from "./production";

export function assertMembershipWritesAllowed() {
  if (productionWriterRequested()) {
    subscriptionWriterOptions();
    return;
  }
  const safety = assertCommerceWritesAllowed();
  if (safety.runtime !== "local" || !safety.localDockerOnly)
    throw new FixedMessageError("Membership lifecycle writes require local Docker");
  // The same key the CourseBuilder Stripe provider reads (coursebuilder/stripe-provider.ts).
  const token = getEnv("STRIPE_SECRET_TOKEN");
  if (!token || (!token.startsWith("sk_test_") && !token.startsWith("rk_test_")))
    throw new FixedMessageError("Local membership writes require a Stripe test key");
}

/** UI checks fail closed. A live delivery with broken configuration must
 * retry instead of quietly acknowledging and dropping the event. */
export function membershipWritesAllowed() {
  try {
    assertMembershipWritesAllowed();
    return true;
  } catch {
    return false;
  }
}

export function membershipDeliveryAllowed() {
  if (!productionWriterRequested()) return membershipWritesAllowed();
  assertMembershipWritesAllowed();
  return true;
}

/** The individual rollout never authorizes team mutations or invitations. */
export function assertTeamWritesAllowed() {
  if (productionWriterRequested()) throw new FixedMessageError("Team changes are closed");
  assertMembershipWritesAllowed();
}

export function teamWritesAllowed() {
  return !productionWriterRequested() && membershipWritesAllowed();
}
