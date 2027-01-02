import { z } from "zod";
import { rosterVersion } from "./roster-version";
import { and, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";

import { getCourseBuilderAdapter, getEggheadDatabase } from "../db/adapter";
import {
  entitlements,
  merchantSubscription,
  organizationMemberships,
  products,
  subscription,
  users,
} from "../db/schema";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
  subscriptionGrantId,
} from "./access";
import { reportSubscriptionWarning } from "./alerts";
import { isTeamSubscription, teamInviteKey, teamSubscriptionFieldsSchema } from "./team-contracts";
import {
  LEGACY_GRANT_READ_LIMIT,
  rowAvailableSeats,
  rowState,
  rowInviteState,
} from "./legacy-adoption";
import {
  subscriptionAvailableSeats,
  subscriptionGrantsAccess,
  subscriptionNeedsCapacityReview,
  type InviteSeatState,
} from "./lifecycle";
import { overCapacityFlags } from "./over-capacity-copy";
import { getSubscriptionStore } from "./store";

const signedTestReceipt = z.object({
  version: z.literal(1),
  origin: z.literal("signed"),
  quote: z.object({ mode: z.literal("test") }),
});

export type TeamSubscriptionMember = {
  email: string;
  entitlementId: string;
  isOwner: boolean;
  /** When they came to this team, and never earlier: see `joinDates`. */
  joinedAt: Date;
  name: string | null;
  userId: string;
};

export type OwnedTeamSubscription = {
  availableSeats: number;
  capacityReviewRequired: boolean;
  /** Over capacity and still granting access (the lifecycle's paid-through rule). */
  capacityAccessKept: boolean;
  version?: string;
  signedTestTeam?: boolean;
  id: string;
  inviteKey: string | null;
  members: TeamSubscriptionMember[];
  ownerHasSeat: boolean;
  ownerId: string;
  productName: string;
  stripeSubscriptionId: string;
  totalSeats: number;
  usedSeats: number;
};

export type TeamMembershipAccess = {
  ownerEmail: string | null;
  ownerId: string;
  ownerName: string | null;
  productName: string;
  subscriptionId: string;
};

export type TeamInviteDetails = TeamMembershipAccess & {
  availableSeats: number;
  inviteKey: string | null;
  inviteState: InviteSeatState;
  totalSeats: number;
};

/** The team this person has a seat on. Somebody else's team comes before one they own, so that
 * an owner with a seat on both still learns what the other owner can see. */
export async function getTeamMembershipForUser(
  userId: string,
): Promise<TeamMembershipAccess | null> {
  const adapter = getCourseBuilderAdapter();
  const db = getEggheadDatabase();
  const seatEntitlements = await db.query.entitlements.findMany({
    where: and(
      eq(entitlements.userId, userId),
      eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
      isNull(entitlements.deletedAt),
      // NULL expiry means no expiry, but only for subscription seat grants.
      or(
        gt(entitlements.expiresAt, new Date()),
        and(
          isNull(entitlements.expiresAt),
          eq(entitlements.entitlementType, EGGHEAD_SUBSCRIPTION_ENTITLEMENT),
        ),
      ),
    ),
  });
  const subscriptionIds = seatEntitlements
    .map((entitlement) => entitlement.sourceId)
    .filter((sourceId): sourceId is string => Boolean(sourceId));
  if (subscriptionIds.length === 0) return null;

  const subscriptions = await db.query.subscription.findMany({
    where: and(
      inArray(subscription.id, subscriptionIds),
      inArray(subscription.status, CURRENT_SUBSCRIPTION_STATUSES),
    ),
  });
  const teams = subscriptions.flatMap((candidate) => {
    const fields = teamSubscriptionFieldsSchema.safeParse(candidate.fields);
    return fields.success && isTeamSubscription(candidate.fields)
      ? [{ teamSubscription: candidate, ownerId: fields.data.ownerId }]
      : [];
  });
  const found = teams.find(({ ownerId }) => ownerId !== userId) ?? teams[0];
  if (!found) return null;
  const { teamSubscription, ownerId } = found;

  const [owner, product] = await Promise.all([
    adapter.getUserById(ownerId),
    db.query.products.findFirst({ where: eq(products.id, teamSubscription.productId) }),
  ]);

  return {
    ownerEmail: owner?.email ?? null,
    ownerId,
    ownerName: owner?.name ?? null,
    productName: product?.name ?? "egghead team membership",
    subscriptionId: teamSubscription.id,
  };
}

export async function getTeamInviteDetails(
  subscriptionId: string,
): Promise<TeamInviteDetails | null> {
  const adapter = getCourseBuilderAdapter();
  const db = getEggheadDatabase();
  // Any status: a suspended team's invite says "paused", an ended one "closed".
  const teamSubscription = await db.query.subscription.findFirst({
    where: eq(subscription.id, subscriptionId),
  });
  const fields = teamSubscriptionFieldsSchema.safeParse(teamSubscription?.fields);
  if (!teamSubscription || !fields.success || !isTeamSubscription(teamSubscription.fields))
    return null;

  const [owner, product, grants] = await Promise.all([
    adapter.getUserById(fields.data.ownerId),
    db.query.products.findFirst({ where: eq(products.id, teamSubscription.productId) }),
    // Every grant, removed ones included: legacy adoption needs the same rows the
    // seat writer reads, so this page and the writer agree on availability.
    db
      .select({
        userId: entitlements.userId,
        createdAt: entitlements.createdAt,
        deletedAt: entitlements.deletedAt,
        expiresAt: entitlements.expiresAt,
        metadata: entitlements.metadata,
      })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.sourceId, teamSubscription.id),
          eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
        ),
      )
      .limit(LEGACY_GRANT_READ_LIMIT),
  ]);

  const row = {
    fields: teamSubscription.fields,
    rowStatus: teamSubscription.status,
    rowCreatedAt: teamSubscription.createdAt,
    grants,
    now: Date.now(),
  };
  return {
    availableSeats: rowAvailableSeats(row),
    inviteKey: teamInviteKey(teamSubscription.fields),
    inviteState: rowInviteState(row),
    ownerEmail: owner?.email ?? null,
    ownerId: fields.data.ownerId,
    ownerName: owner?.name ?? null,
    productName: product?.name ?? "egghead team membership",
    subscriptionId: teamSubscription.id,
    totalSeats: fields.data.seats,
  };
}

/**
 * A team from the old site came with the plan's first day on every seat, and the day a person
 * joined is only on their membership of the organization. So the later of the two counts. Without
 * a membership, or if one of theirs has no date or a date ahead, it's today until somebody
 * repairs the row: a date shown to the owner may be late, but never before the person joined.
 */
async function joinDates(
  organizationId: string | null,
  seats: ReadonlyArray<{ userId: string; seatedAt: number }>,
): Promise<Map<string, Date>> {
  const userIds = seats.map((seat) => seat.userId);
  const rows =
    organizationId && userIds.length
      ? await getEggheadDatabase()
          .select({
            userId: organizationMemberships.userId,
            createdAt: organizationMemberships.createdAt,
          })
          .from(organizationMemberships)
          .where(
            and(
              eq(organizationMemberships.organizationId, organizationId),
              inArray(organizationMemberships.userId, userIds),
            ),
          )
      : [];
  const now = Date.now();
  let unknown = 0;
  const joined = new Map(
    seats.map(({ userId, seatedAt }) => {
      const dates = rows
        .filter((row) => row.userId === userId)
        .map((row) => row.createdAt?.getTime() ?? Number.NaN);
      const known = dates.length > 0 && dates.every((at) => at > 0 && at <= now);
      if (!known) unknown += 1;
      return [userId, new Date(known ? Math.max(seatedAt, ...dates) : now)];
    }),
  );
  if (unknown) reportSubscriptionWarning("team-join-date-unknown", { people: unknown });
  return joined;
}

export async function getOwnedTeamSubscription(
  userId: string,
): Promise<(OwnedTeamSubscription & { learningEnabled: boolean }) | null> {
  const adapter = getCourseBuilderAdapter();
  const db = getEggheadDatabase();
  const memberships = await adapter.getMembershipsForUser(userId);
  const organizationIds = memberships
    .map((membership) => membership.organizationId)
    .filter((organizationId): organizationId is string => Boolean(organizationId));

  if (organizationIds.length === 0) return null;

  const subscriptions = await db.query.subscription.findMany({
    where: and(
      inArray(subscription.organizationId, organizationIds),
      inArray(subscription.status, [
        ...CURRENT_SUBSCRIPTION_STATUSES,
        "unpaid",
        "paused",
        "incomplete",
      ]),
    ),
    orderBy: desc(subscription.createdAt),
    limit: 100,
  });
  const ownedCandidates = subscriptions.flatMap((candidate) => {
    const fields = teamSubscriptionFieldsSchema.safeParse(candidate.fields);
    if (
      !fields.success ||
      fields.data.ownerId !== userId ||
      !isTeamSubscription(candidate.fields)
    ) {
      return [];
    }

    return [{ fields: fields.data, subscription: candidate }];
  });
  if (ownedCandidates.length === 0) return null;

  const storedMerchantSubscriptions = await db.query.merchantSubscription.findMany({
    where: inArray(
      merchantSubscription.id,
      ownedCandidates.map((candidate) => candidate.subscription.merchantSubscriptionId),
    ),
  });
  const merchantSubscriptionsById = new Map(
    storedMerchantSubscriptions.map((storedSubscription) => [
      storedSubscription.id,
      storedSubscription,
    ]),
  );
  const ownedCandidate = ownedCandidates.find((candidate) =>
    Boolean(
      merchantSubscriptionsById.get(candidate.subscription.merchantSubscriptionId)?.identifier,
    ),
  );
  if (!ownedCandidate) return null;

  const ownedSubscription = ownedCandidate.subscription;
  const parsedFields = ownedCandidate.fields;
  const storedMerchantSubscription = merchantSubscriptionsById.get(
    ownedSubscription.merchantSubscriptionId,
  );
  if (!storedMerchantSubscription?.identifier) return null;
  const storedProduct = await db.query.products.findFirst({
    where: eq(products.id, ownedSubscription.productId),
  });

  const stripeSubscriptionId = storedMerchantSubscription.identifier;
  // Every grant, removed ones included, as the seat writer's adoption reads them;
  // only live grants are listed as members of a legacy row.
  const allSeatEntitlements = await db.query.entitlements.findMany({
    where: and(
      eq(entitlements.sourceId, ownedSubscription.id),
      eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
    ),
    with: { user: true },
    limit: LEGACY_GRANT_READ_LIMIT,
  });
  const seatEntitlements = allSeatEntitlements.filter((entitlement) => !entitlement.deletedAt);
  const row = {
    fields: ownedSubscription.fields,
    rowStatus: ownedSubscription.status,
    rowCreatedAt: ownedSubscription.createdAt,
    grants: allSeatEntitlements,
    now: Date.now(),
  };
  const state = rowState(row);
  const stored = ownedSubscription.fields?.["membershipState"] !== undefined;
  // Keep ordinary legacy lists limited to live grants. Confirmation must show
  // every assignment the locked writer will consider, including suspended ones.
  const roster = state && (stored || subscriptionNeedsCapacityReview(state)) ? state : null;
  const assignedUsers = roster
    ? roster.assignments.length
      ? await db
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(
            inArray(
              users.id,
              roster.assignments.map((assignment) => assignment.userId),
            ),
          )
      : []
    : [];
  const usersById = new Map(assignedUsers.map((user) => [user.id, user]));
  const joined = await joinDates(
    ownedSubscription.organizationId,
    roster
      ? roster.assignments.map(({ userId: id, assignedAt }) => ({
          userId: id,
          seatedAt: assignedAt,
        }))
      : seatEntitlements.flatMap((entitlement) =>
          entitlement.user
            ? [{ userId: entitlement.user.id, seatedAt: entitlement.createdAt.getTime() }]
            : [],
        ),
  );
  const members = roster
    ? roster.assignments.flatMap<TeamSubscriptionMember>((assignment) => {
        const user = usersById.get(assignment.userId);
        return user
          ? [
              {
                email: user.email,
                entitlementId: subscriptionGrantId(stripeSubscriptionId, user.id),
                isOwner: user.id === parsedFields.ownerId,
                joinedAt: joined.get(user.id) ?? new Date(),
                name: user.name ?? null,
                userId: user.id,
              },
            ]
          : [];
      })
    : seatEntitlements.flatMap<TeamSubscriptionMember>((entitlement) =>
        entitlement.user
          ? [
              {
                email: entitlement.user.email,
                entitlementId: entitlement.id,
                isOwner: entitlement.user.id === parsedFields.ownerId,
                joinedAt: joined.get(entitlement.user.id) ?? new Date(),
                name: entitlement.user.name,
                userId: entitlement.user.id,
              },
            ]
          : [],
      );
  const usedSeats = roster ? roster.assignments.length : members.length;

  return {
    learningEnabled: state !== null && subscriptionGrantsAccess(state, row.now),
    availableSeats: state ? subscriptionAvailableSeats(state, row.now) : 0,
    ...(state
      ? overCapacityFlags(state, row.now)
      : { capacityReviewRequired: false, capacityAccessKept: false }),
    ...(roster ? { version: rosterVersion(roster) } : {}),
    signedTestTeam:
      stored &&
      state?.kind === "team" &&
      state.ownerId === userId &&
      ownedSubscription.fields?.["teamActivated"] === true &&
      signedTestReceipt.safeParse(ownedSubscription.fields["teamCheckout"]).success,
    id: ownedSubscription.id,
    inviteKey: teamInviteKey(ownedSubscription.fields),
    members,
    ownerHasSeat: members.some((member) => member.isOwner),
    ownerId: parsedFields.ownerId,
    productName: storedProduct?.name ?? "egghead team membership",
    stripeSubscriptionId: storedMerchantSubscription.identifier,
    totalSeats: state?.seats ?? parsedFields.seats,
    usedSeats,
  };
}

export async function grantTeamSubscriptionSeat(input: {
  /** The invitation this seat is taken with, or null when the owner takes one themselves. */
  invite: { key: string | null } | null;
  ownerId: string;
  seatUserId: string;
  subscriptionId: string;
}) {
  return getSubscriptionStore().assignSeat(
    { ownerId: input.ownerId, subscriptionId: input.subscriptionId, userId: input.seatUserId },
    input.invite,
  );
}

/** A new invite link for the owner's team. Every earlier invitation stops working. */
export async function renewTeamInvites(input: { ownerId: string; subscriptionId: string }) {
  return getSubscriptionStore().renewInvites(input);
}

export async function removeTeamSubscriptionSeat(input: {
  ownerId: string;
  subscriptionId: string;
  userId: string;
}) {
  return getSubscriptionStore().removeSeat(input);
}
