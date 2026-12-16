// The words an over-capacity team's owner sees (team-seats S3). Approved by
// Piston, 2026-12-16. The access assurance appears only while the lifecycle's
// paid-through rule still grants access (`capacityAccessKept`), so the page never
// promises access CourseBuilder doesn't give (Macroscope, PR 183).

import {
  subscriptionGrantsAccess,
  subscriptionNeedsCapacityReview,
  type SubscriptionState,
} from "./lifecycle";

/** Over capacity, and whether the same rule that grants access still holds. */
export function overCapacityFlags(state: SubscriptionState, now: number) {
  const capacityReviewRequired = subscriptionNeedsCapacityReview(state);
  return {
    capacityReviewRequired,
    capacityAccessKept: capacityReviewRequired && subscriptionGrantsAccess(state, now),
  };
}

export const OVER_CAPACITY_HEADING = "Your team has more members than paid seats.";

export function overCapacityCopy(accessKept: boolean) {
  return accessKept
    ? {
        teamBanner:
          "Your team has more members than paid seats. Your team still has access; choose who keeps a seat below.",
        pricingBody: "Your team still has access. Choose who keeps a seat.",
      }
    : {
        teamBanner: "Your team has more members than paid seats. Choose who keeps a seat below.",
        pricingBody: "Choose who keeps a seat.",
      };
}
