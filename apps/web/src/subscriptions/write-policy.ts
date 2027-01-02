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

/** Explicit default-off production opt-in for team roster mutations,
 * invitations, team fulfillment, and payment recovery. Separate from new team
 * sales (`EGGHEAD_TEAM_CHECKOUT_ENABLED=1`) so pausing sales keeps active
 * teams and in-flight fulfillment operational.
 */
export function productionTeamWritesEnabled(env: Record<string, string | undefined> = process.env) {
  return env["EGGHEAD_TEAM_WRITES_ENABLED"] === "1";
}

/** The individual rollout never authorizes team mutations or invitations.
 * Production team writes require both `EGGHEAD_TEAM_WRITES_ENABLED=1` and
 * the constrained production membership writer prerequisites.
 */
export function assertTeamWritesAllowed() {
  if (productionWriterRequested() && !productionTeamWritesEnabled())
    throw new FixedMessageError("Team changes are closed");
  assertMembershipWritesAllowed();
}

export function teamWritesAllowed() {
  try {
    assertTeamWritesAllowed();
    return true;
  } catch {
    return false;
  }
}

export function teamGraceEnabled() {
  return (
    process.env["EGGHEAD_TEAM_GRACE_ENABLED"] === "1" &&
    !productionWriterRequested() &&
    teamWritesAllowed()
  );
}
