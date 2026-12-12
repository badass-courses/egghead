import { subscriptionStateSchema, type SubscriptionSnapshot } from "./lifecycle";

/** Persist with the subscription INSERT, before any concurrent lifecycle event
 * can adopt it. A team buys capacity; only the buyer is assigned initially.
 */
export function initialCheckoutState(ownerId: string, snapshot: SubscriptionSnapshot, now: number) {
  return subscriptionStateSchema.parse({
    ownerId,
    kind: snapshot.initialKind === "team" || snapshot.seats > 1 ? "team" : "individual",
    seats: snapshot.seats,
    status: snapshot.status,
    currentPeriodEnd: snapshot.currentPeriodEnd,
    assignments: [{ userId: ownerId, assignedAt: now }],
    revision: null,
    reduction: null,
  });
}
