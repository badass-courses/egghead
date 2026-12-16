// Team handover (team-seats S5): the pure half of `adoptHandedOver`. It turns a
// Rails team that the access-delta import already projected into CourseBuilder
// (an `eh_org` organization, organization memberships and live
// `rails_account_subscription` grants) into CourseBuilder's own lifecycle state,
// or names every reason it must stay on Rails. No I/O, no Stripe write.
//
// Piston's S5 rulings (2026-12-16): the customer marker is the only Stripe write;
// one store transaction switches access; an unmapped member is a hold with a desk
// case, never a skip.

import { reconcileBilling, type SubscriptionSnapshot, type SubscriptionState } from "./lifecycle";
import { MAX_TEAM_SEATS } from "./team-contracts";

export const IMPORTED_SUBSCRIPTION_SOURCE = "rails_account_subscription";
export const IMPORTED_ACCESS_TYPE = "egghead_all_access_subscription";

/** A live (deletedAt null) imported grant for one Rails account subscription. */
export type ImportedGrant = {
  readonly id: string;
  readonly entitlementType: string;
  /** null for the organization-level grant. */
  readonly userId: string | null;
  readonly organizationId: string | null;
  readonly organizationMembershipId: string | null;
  readonly createdAt: Date;
};

/** An organization membership in the team's organization, with the import's role flags. */
export type ImportedMembership = {
  readonly id: string;
  readonly userId: string;
  readonly hasAccountOwnerRole: boolean;
  readonly hasAccountMemberRole: boolean;
};

/** Every reason a team stays on Rails, by name. Value-free. */
export type HandoverHold =
  | "no_imported_grants"
  | "unexpected_grant"
  | "mixed_organizations"
  | "owner_not_unique"
  | "duplicate_member"
  | "malformed_member_grant"
  /** The Stripe customer is already CourseBuilder's for a different user. */
  | "customer_owner_conflict"
  | "roster_unmapped"
  | "seats_over_capacity"
  | "status_not_eligible"
  /**
   * The customer has an open, draft or pending invoice item, or an open dispute
   * (Piston, 2026-12-16): money is moving, so the team is not flipped mid-flight.
   */
  | "billing_in_flight";

export type HandoverPlan = {
  readonly organizationId: string;
  readonly ownerId: string;
  readonly state: SubscriptionState;
  /** Every live imported grant for the source; the adoption closes exactly these. */
  readonly closedGrantIds: readonly string[];
  /** Memberships whose Rails member flag the adoption clears (see `clearMemberRole`). */
  readonly clearedMembershipIds: readonly string[];
};

const ELIGIBLE = new Set<SubscriptionSnapshot["status"]>(["active", "trialing", "past_due"]);

/**
 * Plan one adoption. `railsHolders` is Rails' count of `account_member` users on
 * the account (the runner's `SubscriptionFacts.seats.holders`). The import only
 * projects members it could map to a CourseBuilder user, so fewer live member
 * grants than holders means someone would lose access: `roster_unmapped`.
 */
export function planHandoverAdoption(input: {
  readonly grants: readonly ImportedGrant[];
  readonly memberships: readonly ImportedMembership[];
  readonly snapshot: SubscriptionSnapshot;
  readonly railsHolders: number;
  /** From the runner's Stripe read; see the `billing_in_flight` hold. */
  readonly billingInFlight: boolean;
}):
  | { readonly status: "planned"; readonly plan: HandoverPlan }
  | { readonly status: "held"; readonly holds: readonly HandoverHold[] } {
  const holds = new Set<HandoverHold>();
  const { grants, memberships, snapshot } = input;
  if (grants.length === 0) return { status: "held", holds: ["no_imported_grants"] };
  if (grants.some((grant) => grant.entitlementType !== IMPORTED_ACCESS_TYPE))
    holds.add("unexpected_grant");
  const organizations = new Set(grants.map((grant) => grant.organizationId));
  const organizationId = grants[0]?.organizationId ?? null;
  if (organizations.size !== 1 || !organizationId) holds.add("mixed_organizations");

  const memberGrants = grants.filter((grant) => grant.userId !== null);
  const members = new Map<string, number>();
  for (const grant of memberGrants) {
    if (grant.userId === null) continue;
    if (members.has(grant.userId)) holds.add("duplicate_member");
    if (!grant.organizationMembershipId || grant.organizationId !== organizationId)
      holds.add("malformed_member_grant");
    const at = grant.createdAt.getTime();
    members.set(grant.userId, Math.min(members.get(grant.userId) ?? at, at));
  }
  if (members.size !== input.railsHolders) holds.add("roster_unmapped");
  if (members.size > snapshot.seats || members.size > MAX_TEAM_SEATS)
    holds.add("seats_over_capacity");
  if (!ELIGIBLE.has(snapshot.status)) holds.add("status_not_eligible");
  if (input.billingInFlight) holds.add("billing_in_flight");

  const owners = memberships.filter((membership) => membership.hasAccountOwnerRole);
  const ownerIds = new Set(owners.map((membership) => membership.userId));
  const ownerId = owners[0]?.userId;
  if (ownerIds.size !== 1 || !ownerId) holds.add("owner_not_unique");

  if (holds.size > 0 || !organizationId || !ownerId)
    return { status: "held", holds: [...holds].toSorted((a, b) => a.localeCompare(b)) };

  const assignments = [...members.entries()]
    .map(([userId, assignedAt]) => ({ userId, assignedAt }))
    .toSorted((a, b) => a.assignedAt - b.assignedAt || a.userId.localeCompare(b.userId));
  const initial: SubscriptionState = {
    ownerId,
    kind: "team",
    seats: snapshot.seats,
    status: snapshot.status,
    currentPeriodEnd: snapshot.currentPeriodEnd,
    assignments,
    revision: null,
    reduction: null,
  };
  // The adoption read is the team's first CourseBuilder observation: it sets the
  // revision, so an older Stripe event that arrives later is stale.
  const state = reconcileBilling(initial, snapshot).state;
  return {
    status: "planned",
    plan: {
      organizationId,
      ownerId,
      state,
      closedGrantIds: grants.map((grant) => grant.id).toSorted((a, b) => a.localeCompare(b)),
      clearedMembershipIds: memberships
        .filter((membership) => membership.hasAccountMemberRole)
        .map((membership) => membership.id)
        .toSorted((a, b) => a.localeCompare(b)),
    },
  };
}

/** What the subscription row records about its handover, for replay and the inverse. */
export type HandoverRecord = {
  readonly state: "adopted" | "released";
  readonly source: typeof IMPORTED_SUBSCRIPTION_SOURCE;
  readonly sourceId: string;
  readonly adoptedAt: number;
  readonly releasedAt: number | null;
  readonly closedGrantIds: readonly string[];
  readonly clearedMembershipIds: readonly string[];
};

/**
 * The inverse, for a handback: which closed imported grants and cleared member
 * flags come back. Only for people still on CourseBuilder's roster (the
 * organization grant always comes back). Roster changes made in CourseBuilder
 * after the adoption are reported for Support to copy into Rails by hand
 * (ADR-0001 open question 1); the inverse never invents a Rails grant.
 */
export function planHandoverRelease(input: {
  readonly record: HandoverRecord;
  readonly state: SubscriptionState;
  readonly closedGrants: readonly { readonly id: string; readonly userId: string | null }[];
  readonly clearedMemberships: readonly { readonly id: string; readonly userId: string }[];
}) {
  const roster = new Set(input.state.assignments.map((assignment) => assignment.userId));
  const reopenGrantIds = input.closedGrants
    .filter((grant) => grant.userId === null || roster.has(grant.userId))
    .map((grant) => grant.id)
    .toSorted((a, b) => a.localeCompare(b));
  const restoreMembershipIds = input.clearedMemberships
    .filter((membership) => roster.has(membership.userId))
    .map((membership) => membership.id)
    .toSorted((a, b) => a.localeCompare(b));
  const imported = new Set(
    input.closedGrants.flatMap((grant) => (grant.userId === null ? [] : [grant.userId])),
  );
  return {
    reopenGrantIds,
    restoreMembershipIds,
    /** Added in CourseBuilder after the adoption: no Rails grant to reopen. */
    addedInCourseBuilder: [...roster].filter((userId) => !imported.has(userId)).length,
    /** Removed in CourseBuilder after the adoption: their Rails grant stays closed. */
    removedInCourseBuilder: [...imported].filter((userId) => !roster.has(userId)).length,
  };
}
