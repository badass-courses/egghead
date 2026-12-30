// Team handover (team-seats S5): the pure half of `adoptHandedOver` and
// `releaseHandedOver`. It turns a Rails team that the access-delta import
// already projected into CourseBuilder (an `eh_org` organization, organization
// memberships and live `rails_account_subscription` grants) into CourseBuilder's
// own lifecycle state, or names every reason it must stay on Rails. No I/O, no
// Stripe write.
//
// Piston's S5 rulings (2026-12-16): the customer marker is the only Stripe write;
// one store transaction switches access; any doubt is a named hold that writes
// nothing, never a skip. Review r1 (R1-R4, R7, R8): the roster is checked by
// identity, never by count alone; truncated or malformed reads hold; the
// organization must carry no access but this team's; handback restores exactly
// what adoption recorded.

import {
  reconcileBilling,
  subscriptionGrantsAccess,
  type SubscriptionSnapshot,
  type SubscriptionState,
} from "./lifecycle";
import { MAX_TEAM_SEATS } from "./team-contracts";

export const IMPORTED_SUBSCRIPTION_SOURCE = "rails_account_subscription";
export const IMPORTED_ACCESS_TYPE = "egghead_all_access_subscription";
/**
 * The most ids the handover writer takes in one IN list (its statement template
 * collapses 1 to 100 placeholders; handover-writer.test.ts pins this number). A
 * longer write would be refused by the writer, so it is a named hold first (N1).
 */
export const HANDOVER_ID_LIST_LIMIT = 100;

/** A grant adoption closed, with the person it granted (null: the organization grant). */
export type RecordedGrant = { readonly id: string; readonly userId: string | null };
/** A membership adoption cleared, with its person (review r2 N5). */
export type RecordedMembership = { readonly id: string; readonly userId: string };

/** A live (deletedAt null) imported grant for one Rails account subscription. */
export type ImportedGrant = {
  readonly id: string;
  readonly entitlementType: string;
  /** null for the organization-level grant. */
  readonly userId: string | null;
  readonly organizationId: string | null;
  readonly organizationMembershipId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
};

/**
 * An organization membership in the team's organization. `roles` is null when
 * the row's fields don't decode; such a row is a hold, never dropped (R3).
 */
export type ImportedMembership = {
  readonly id: string;
  readonly userId: string | null;
  readonly roles: { readonly owner: boolean; readonly member: boolean } | null;
  /**
   * `pnpm old-team:member` put this person on the team or took them off it, and
   * when (ms). Rails never hears of it, so its list still says the opposite.
   */
  readonly change: { readonly state: "added" | "removed"; readonly at: number } | null;
};

/**
 * Who is on the team here (PR 189 M1): each member grant's person, once, in
 * grant order, then whoever an operator added, who has a seat and no grant of
 * their own. `changed` is everybody an operator added or took off. The one
 * definition adoption and the runner's facts both use, so the facts never call a
 * roster projected that adoption would hold (r1 Opus residual 4).
 */
export function handoverRoster(
  grants: readonly { readonly userId: string | null }[],
  memberships: readonly Pick<ImportedMembership, "userId" | "change">[],
): { readonly people: readonly string[]; readonly changed: readonly string[] } {
  const withGrants = grants.flatMap((grant) => (grant.userId === null ? [] : [grant.userId]));
  const byHand = memberships.flatMap(({ userId, change }) =>
    userId === null || change === null ? [] : [{ userId, state: change.state }],
  );
  const added = byHand.filter(({ state }) => state === "added");
  return {
    people: [...new Set([...withGrants, ...added.map(({ userId }) => userId)])],
    changed: [...new Set(byHand.map(({ userId }) => userId))],
  };
}

/** Who is on an imported team here, for the runner's facts. */
export type RosterFacts = {
  /** Rails user ids of everybody no operator changed; null where one has none. */
  readonly rosterIds: readonly (string | null)[];
  /** Rails user ids of whoever an operator added or took off here. */
  readonly changedIds: readonly string[];
  /** How many an operator changed, with or without a Rails id. */
  readonly changed: number;
  /** Everybody on the team, and whether its owner has a seat. */
  readonly people: number;
  readonly ownerIsMember: boolean;
};

/**
 * What is compared with Rails' list of members: both sides without whoever an
 * operator changed here. Each person's Rails id is their own
 * `egghead_User.legacyRailsUserId`, the generated column over the import's user
 * fields, keyed by CourseBuilder user id; null where the user has none.
 */
export function comparedWithRails(
  { people, changed }: ReturnType<typeof handoverRoster>,
  railsUserIds: ReadonlyMap<string, string | null>,
): { readonly rosterIds: readonly (string | null)[]; readonly changedIds: readonly string[] } {
  const byHand = new Set(changed);
  return {
    rosterIds: people
      .filter((userId) => !byHand.has(userId))
      .map((userId) => railsUserIds.get(userId) ?? null),
    changedIds: changed.flatMap((userId) => railsUserIds.get(userId) ?? []),
  };
}

/** A stored `legacyRailsUserId` as a Rails id: a positive decimal string, else null. */
export function railsUserIdOf(value: string | null): string | null {
  return value !== null && /^[1-9]\d{0,18}$/.test(value) ? value : null;
}

/**
 * The roster has drifted from Rails (PR 189 M1): the Rails `account_member`
 * holders' user ids are not exactly the imported roster's Rails user ids. A
 * roster member with no Rails id is drift too. Counts alone can't see a
 * same-size swap, so this compares identities. Shared by adoption (inside its
 * transaction) and the runner's facts (`seatsProjectedToCb`).
 */
export function rosterDrift(
  railsHolderIds: readonly string[],
  rosterIds: readonly (string | null)[],
): boolean {
  if (rosterIds.some((railsId) => railsId === null)) return true;
  const rails = new Set(railsHolderIds);
  const roster = new Set(rosterIds);
  return (
    rails.size !== railsHolderIds.length ||
    roster.size !== rosterIds.length ||
    rails.size !== roster.size ||
    [...roster].some((railsId) => railsId === null || !rails.has(railsId))
  );
}

/** Every reason a team stays on Rails, by name. Value-free. */
export type HandoverHold =
  | "no_imported_grants"
  | "unexpected_grant"
  | "mixed_organizations"
  /** Not exactly one organization-level imported grant. */
  | "organization_grant_not_unique"
  | "duplicate_member"
  | "malformed_member_grant"
  /** A membership with no user or undecodable role fields (R3). */
  | "membership_malformed"
  /** A user with two memberships in the organization: no single row to bind. */
  | "duplicate_membership"
  /** Member-grant users and member-flag users are not the same people (R1). */
  | "roster_mismatch"
  /** A member grant points at a membership other than that user's own (R1). */
  | "membership_mismatch"
  /** Rails counts a different number of members than the import projected. */
  | "roster_unmapped"
  /** Somebody an operator took off here still has a seat or a grant of their own. */
  | "changed_by_hand_unclear"
  /** Rails' member user ids are not the imported roster's Rails user ids (PR 189 M1). */
  | "roster_drift"
  | "owner_not_unique"
  /** A locking read hit its limit; rows past it would be missed (R3). */
  | "read_truncated"
  /** The organization carries a live grant outside this team's imported set (R7). */
  | "organization_shared"
  /** An imported grant with no expiry or one already past (R4). */
  | "stale_grant"
  /** Stripe did not report the seat quantity (R4). */
  | "seats_unreported"
  /** The quantity is outside what a CourseBuilder team can hold (R4). */
  | "seats_out_of_range"
  | "seats_over_capacity"
  | "status_not_eligible"
  /** Eligible status, but past the paid-through date: nobody would get access. */
  | "not_paid_through"
  /**
   * The customer has an open, draft or pending invoice item, or an open dispute
   * (Piston, 2026-12-16): money is moving, so the team is not flipped mid-flight.
   */
  | "billing_in_flight"
  /** A Stripe subscription schedule is attached (R4). */
  | "schedule_active"
  /** The Stripe customer is already CourseBuilder's for a different user. */
  | "customer_owner_conflict"
  /** A re-adoption whose customer or product differs from the stored rows (R9). */
  | "readoption_identity_changed"
  /** A re-adoption whose CourseBuilder grant sits in another organization (r2 N3). */
  | "readoption_organization_changed"
  /** More ids to write in one statement than the handover writer takes (r2 N1). */
  | "roster_too_large";

export type HandoverPlan = {
  readonly organizationId: string;
  readonly ownerId: string;
  readonly state: SubscriptionState;
  /** Every live imported grant for the source, with its person; adoption closes exactly these. */
  readonly closedGrants: readonly RecordedGrant[];
  /** The member-flag memberships the adoption clears, with their person: the roster's own rows. */
  readonly clearedMemberships: readonly RecordedMembership[];
  /** Each roster member's own membership row, for the projection. */
  readonly membershipFor: ReadonlyMap<string, string>;
  /** People on the team here whom Rails doesn't list, and the other way round. */
  readonly addedHere: number;
  readonly takenOffHere: number;
};

// The statuses the paid-through rule can grant. Trialing never grants
// (strictPaidThroughRule), so a trialing team would lose access: it holds.
const ELIGIBLE = new Set<SubscriptionSnapshot["status"]>(["active", "past_due"]);
const byName = (a: string, b: string) => a.localeCompare(b);
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((value) => b.has(value));

/**
 * Plan one adoption from the rows the store locked. `railsHolders` is Rails'
 * count of `account_member` users on the account (the runner's facts).
 * `now` is milliseconds.
 */
export function planHandoverAdoption(input: {
  readonly grants: readonly ImportedGrant[];
  readonly memberships: readonly ImportedMembership[];
  /** Every live grant on the organization, any source, for the R7 check. */
  readonly organizationGrantIds: readonly string[];
  /** Any locking read that returned its limit (R3). */
  readonly truncated: boolean;
  readonly snapshot: SubscriptionSnapshot;
  readonly railsHolders: number;
  /** Rails' `account_member` holders' user ids, read with the count (PR 189 M1). */
  readonly railsHolderIds: readonly string[];
  /** The roster's and the changed people's Rails ids, read locked from `egghead_User`. */
  readonly railsUserIds: ReadonlyMap<string, string | null>;
  /** From the runner's Stripe read; see the `billing_in_flight` hold. */
  readonly billingInFlight: boolean;
  /** From the runner's Stripe read; see the `schedule_active` hold. */
  readonly scheduleActive: boolean;
  readonly now: number;
}):
  | { readonly status: "planned"; readonly plan: HandoverPlan }
  | { readonly status: "held"; readonly holds: readonly HandoverHold[] } {
  const holds = new Set<HandoverHold>();
  const { grants, memberships, snapshot } = input;
  if (grants.length === 0)
    return {
      status: "held",
      holds: input.truncated ? ["no_imported_grants", "read_truncated"] : ["no_imported_grants"],
    };
  if (input.truncated) holds.add("read_truncated");
  if (grants.some((grant) => grant.entitlementType !== IMPORTED_ACCESS_TYPE))
    holds.add("unexpected_grant");
  const organizations = new Set(grants.map((grant) => grant.organizationId));
  const organizationId = grants[0]?.organizationId ?? null;
  if (organizations.size !== 1 || !organizationId) holds.add("mixed_organizations");
  if (grants.filter((grant) => grant.userId === null).length !== 1)
    holds.add("organization_grant_not_unique");
  if (grants.some((grant) => grant.expiresAt === null || grant.expiresAt.getTime() <= input.now))
    holds.add("stale_grant");

  // Memberships: every row decodes, and each user has exactly one.
  const membershipFor = new Map<string, string>();
  const flagged = new Set<string>();
  const owners = new Set<string>();
  for (const membership of memberships) {
    if (!membership.userId || !membership.roles) {
      holds.add("membership_malformed");
      continue;
    }
    if (membershipFor.has(membership.userId)) holds.add("duplicate_membership");
    membershipFor.set(membership.userId, membership.id);
    if (membership.roles.member) flagged.add(membership.userId);
    if (membership.roles.owner) owners.add(membership.userId);
  }

  // The roster, by identity (R1): member-grant users are exactly the member-flag
  // users, and each grant is bound to that user's own membership row.
  const members = new Map<string, number>();
  for (const grant of grants) {
    if (grant.userId === null) continue;
    if (members.has(grant.userId)) holds.add("duplicate_member");
    if (!grant.organizationMembershipId || grant.organizationId !== organizationId)
      holds.add("malformed_member_grant");
    else if (membershipFor.get(grant.userId) !== grant.organizationMembershipId)
      holds.add("membership_mismatch");
    const at = grant.createdAt.getTime();
    members.set(grant.userId, Math.min(members.get(grant.userId) ?? at, at));
  }
  // Whoever an operator added here has a seat and no grant of their own. They were
  // on the team from then on.
  let addedHere = 0;
  let takenOffHere = 0;
  for (const { userId, change, roles } of memberships) {
    if (!userId || !change) continue;
    if (change.state === "added") {
      addedHere += 1;
      members.set(userId, Math.min(members.get(userId) ?? change.at, change.at));
    } else {
      takenOffHere += 1;
      if (members.has(userId) || roles?.member === true) holds.add("changed_by_hand_unclear");
    }
  }
  // The shared roster definition (r2 S3): the same people the facts compare and
  // drift is judged over, so the checks below can never use another roster.
  const shared = handoverRoster(grants, memberships);
  const roster = new Set(shared.people);
  if (!sameSet(roster, flagged)) holds.add("roster_mismatch");
  // Rails doesn't know what an operator changed here, so those people are left out
  // on both sides. Everybody else has to be the same, by identity (M1).
  const compared = comparedWithRails(shared, input.railsUserIds);
  const changedIds = new Set(compared.changedIds);
  const railsIds = input.railsHolderIds.filter((railsId) => !changedIds.has(railsId));
  const leftOut = input.railsHolderIds.length - railsIds.length;
  if (compared.rosterIds.length !== input.railsHolders - leftOut) holds.add("roster_unmapped");
  if (rosterDrift(railsIds, compared.rosterIds)) holds.add("roster_drift");
  // R2 (revised, Piston 2026-12-16): nobody's team access changes at adoption.
  // An owner who is not a Rails member has no team access today, so they are
  // adopted seatless (CourseBuilder owners need no seat); a member owner keeps
  // their seat through the roster like everyone else.
  const ownerId = owners.size === 1 ? [...owners][0] : undefined;
  if (!ownerId) holds.add("owner_not_unique");

  // R7: the organization carries no access but this team's imported grants.
  const closed = new Set(grants.map((grant) => grant.id));
  if (input.organizationGrantIds.some((id) => !closed.has(id))) holds.add("organization_shared");
  // r2 N1: a 100-member team closes 101 grants in one statement.
  // The store reads the roster's and the changed people's accounts in one, too.
  const read = new Set([...shared.people, ...shared.changed]);
  if (closed.size > HANDOVER_ID_LIST_LIMIT || read.size > HANDOVER_ID_LIST_LIMIT)
    holds.add("roster_too_large");

  if (snapshot.seatsReported !== true) holds.add("seats_unreported");
  if (snapshot.seats < 1 || snapshot.seats > MAX_TEAM_SEATS) holds.add("seats_out_of_range");
  if (roster.size > snapshot.seats) holds.add("seats_over_capacity");
  if (!ELIGIBLE.has(snapshot.status)) holds.add("status_not_eligible");
  if (input.billingInFlight) holds.add("billing_in_flight");
  if (input.scheduleActive) holds.add("schedule_active");

  const assignments = [...members.entries()]
    .map(([userId, assignedAt]) => ({ userId, assignedAt }))
    .toSorted((a, b) => a.assignedAt - b.assignedAt || a.userId.localeCompare(b.userId));
  const initial: SubscriptionState = {
    ownerId: ownerId ?? "",
    kind: "team",
    seats: snapshot.seats,
    status: snapshot.status,
    currentPeriodEnd: snapshot.currentPeriodEnd,
    assignments,
    revision: null,
    reduction: null,
  };
  // The same rule that projects grants: an eligible status past its paid-through
  // date would close Rails' grants and give nobody access.
  if (ELIGIBLE.has(snapshot.status) && !subscriptionGrantsAccess(initial, input.now))
    holds.add("not_paid_through");

  if (holds.size > 0 || !organizationId || !ownerId)
    return { status: "held", holds: [...holds].toSorted(byName) };

  // The adoption read is the team's first CourseBuilder observation: it sets the
  // revision, so an older Stripe event that arrives later is stale.
  const state = reconcileBilling(initial, snapshot).state;
  return {
    status: "planned",
    plan: {
      organizationId,
      ownerId,
      state,
      closedGrants: grants
        .map((grant) => ({ id: grant.id, userId: grant.userId }))
        .toSorted((a, b) => byName(a.id, b.id)),
      clearedMemberships: [...roster]
        .map((userId) => ({ id: membershipFor.get(userId) ?? "", userId }))
        .toSorted((a, b) => byName(a.id, b.id)),
      membershipFor: new Map(
        [...roster].map((userId) => [userId, membershipFor.get(userId) ?? ""]),
      ),
      addedHere,
      takenOffHere,
    },
  };
}

/** What the subscription row records about its handover, for replay and the inverse. */
export type HandoverRecord = {
  readonly state: "adopted" | "released";
  readonly source: typeof IMPORTED_SUBSCRIPTION_SOURCE;
  readonly sourceId: string;
  readonly organizationId: string;
  readonly adoptedAt: number;
  readonly releasedAt: number | null;
  readonly closedGrants: readonly RecordedGrant[];
  readonly clearedMemberships: readonly RecordedMembership[];
};

/** Why a handback stays put. Value-free. */
export type ReleaseHold =
  /** No fresh Stripe period end to restore Rails' grants to (R8). */
  | "period_end_unknown"
  /**
   * A recorded grant or membership is gone, moved, on another person, or no
   * longer as adoption left it (R8, r2 N5); or one of CourseBuilder's grants for
   * the subscription sits outside the recorded organization (r2 N4).
   */
  | "restore_mismatch"
  /** More ids to write in one statement than the handover writer takes (r2 N1). */
  | "roster_too_large"
  /** CourseBuilder's grants for the subscription filled the locking read (r3 B3). */
  | "read_truncated"
  /**
   * A recorded membership's fields are neither SQL NULL nor a JSON object, so
   * the flag restore would silently write nothing (r3 B5).
   */
  | "membership_malformed";

/**
 * Who has come to the team here since the move, and who has gone. The old site knows of
 * neither, so a handback undoes both.
 */
export function peopleSinceAdoption(
  record: Pick<HandoverRecord, "clearedMemberships">,
  state: Pick<SubscriptionState, "assignments">,
): { readonly added: readonly string[]; readonly takenOff: readonly string[] } {
  const roster = new Set(state.assignments.map((assignment) => assignment.userId));
  // Everybody on the team at the adoption: their seat comes back with the release,
  // also for somebody an operator had added, who never had a grant of their own.
  const adopted = new Set(record.clearedMemberships.map((membership) => membership.userId));
  return {
    added: [...roster].filter((userId) => !adopted.has(userId)).toSorted(byName),
    takenOff: [...adopted].filter((userId) => !roster.has(userId)).toSorted(byName),
  };
}

/**
 * The inverse, for a handback (R8). It restores exactly what adoption recorded:
 * every closed imported grant and every cleared member flag, whatever CourseBuilder
 * changed since, with Stripe's fresh period end. It never holds on roster changes made
 * in CourseBuilder: by now Rails owns the customer again. The runner asks about them
 * before the marker goes out. The inverse never invents a Rails grant.
 */
export function planHandoverRelease(input: {
  readonly record: HandoverRecord;
  readonly state: SubscriptionState;
  /** The recorded grants, locked by id. */
  readonly grants: readonly {
    readonly id: string;
    readonly userId: string | null;
    readonly sourceType: string;
    readonly sourceId: string;
    readonly organizationId: string | null;
    readonly deletedAt: Date | null;
  }[];
  /** The recorded memberships, locked by id. */
  readonly memberships: readonly {
    readonly id: string;
    readonly organizationId: string | null;
    readonly userId: string | null;
    /** `JSON_TYPE(fields)`: null for SQL NULL. */
    readonly fieldsType: string | null;
  }[];
  /** CourseBuilder's live grants for this subscription, locked: closed by the handback. */
  readonly courseBuilderGrants: readonly {
    readonly id: string;
    readonly organizationId: string | null;
  }[];
  /** The CourseBuilder grant read hit its limit: there may be more. */
  readonly truncated: boolean;
  /** Stripe's current period end, read fresh by the runner (seconds). */
  readonly currentPeriodEnd: number | null;
}):
  | {
      readonly status: "planned";
      readonly reopenGrantIds: readonly string[];
      readonly restoreMembershipIds: readonly string[];
      readonly closeGrantIds: readonly string[];
      readonly expiresAt: Date;
      readonly addedInCourseBuilder: number;
      readonly removedInCourseBuilder: number;
    }
  | { readonly status: "held"; readonly holds: readonly ReleaseHold[] } {
  const { record } = input;
  const holds = new Set<ReleaseHold>();
  if (input.currentPeriodEnd === null) holds.add("period_end_unknown");
  const grantIds = new Set(input.grants.map((grant) => grant.id));
  const membershipIds = new Set(input.memberships.map((membership) => membership.id));
  const grantUser = new Map(record.closedGrants.map((grant) => [grant.id, grant.userId]));
  const membershipUser = new Map(
    record.clearedMemberships.map((membership) => [membership.id, membership.userId]),
  );
  if (
    !sameSet(grantIds, new Set(grantUser.keys())) ||
    input.grants.some(
      (grant) =>
        grant.sourceType !== record.source ||
        grant.sourceId !== record.sourceId ||
        grant.organizationId !== record.organizationId ||
        grant.userId !== grantUser.get(grant.id) ||
        grant.deletedAt === null,
    ) ||
    !sameSet(membershipIds, new Set(membershipUser.keys())) ||
    input.memberships.some(
      (membership) =>
        membership.organizationId !== record.organizationId ||
        membership.userId !== membershipUser.get(membership.id),
    ) ||
    input.courseBuilderGrants.some((grant) => grant.organizationId !== record.organizationId)
  )
    holds.add("restore_mismatch");
  if (
    grantIds.size > HANDOVER_ID_LIST_LIMIT ||
    membershipIds.size > HANDOVER_ID_LIST_LIMIT ||
    input.courseBuilderGrants.length > HANDOVER_ID_LIST_LIMIT
  )
    holds.add("roster_too_large");
  if (input.truncated) holds.add("read_truncated");
  if (
    input.memberships.some(
      (membership) => membership.fieldsType !== null && membership.fieldsType !== "OBJECT",
    )
  )
    holds.add("membership_malformed");
  if (holds.size > 0 || input.currentPeriodEnd === null)
    return { status: "held", holds: [...holds].toSorted(byName) };

  const people = peopleSinceAdoption(record, input.state);
  return {
    status: "planned",
    reopenGrantIds: [...grantIds].toSorted(byName),
    restoreMembershipIds: [...membershipIds].toSorted(byName),
    closeGrantIds: input.courseBuilderGrants.map((grant) => grant.id).toSorted(byName),
    expiresAt: new Date(input.currentPeriodEnd * 1000),
    /** Added in CourseBuilder after the adoption: nothing recorded to restore. */
    addedInCourseBuilder: people.added.length,
    /** Removed in CourseBuilder after the adoption: their seat comes back anyway. */
    removedInCourseBuilder: people.takenOff.length,
  };
}
