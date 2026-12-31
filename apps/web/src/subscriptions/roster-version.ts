import { createHash } from "node:crypto";
import type { SubscriptionState } from "./lifecycle";

// Ignore redundant Stripe observations. Reassigning the same member still changes assignedAt.
export function rosterVersion({ assignments, seats, currentPeriodEnd, status }: SubscriptionState) {
  return createHash("sha256")
    .update(JSON.stringify([assignments, seats, currentPeriodEnd, status]))
    .digest("hex");
}
