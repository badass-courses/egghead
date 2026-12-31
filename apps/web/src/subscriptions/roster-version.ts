import { createHash } from "node:crypto";
import type { SubscriptionState } from "./lifecycle";

// Ignore redundant Stripe observations. Reassigning the same member still changes assignedAt.
export function rosterVersion({ assignments, seats, currentPeriodEnd, status }: SubscriptionState) {
  // The reader and locked writer can fetch the same grants in different orders.
  const members = assignments
    .map(({ userId, assignedAt }) => JSON.stringify([userId, assignedAt]))
    .toSorted();
  return createHash("sha256")
    .update(JSON.stringify([members, seats, currentPeriodEnd, status]))
    .digest("hex");
}
